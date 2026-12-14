import {
  isProposalUndoBlocked,
  type Discussion,
  type Finding,
  type FindingProposal,
  type ProposalBefore,
  type ProposalStatus,
  type ProposalTriageBefore,
  type ProposalUpdateBefore,
} from '@shared/domain';
import type { ReviewEvent } from '@shared/ipc';
import type { ReviewStore } from '../db/review-store';

/**
 * 已提交到 GitHub 的 finding 内容锁定(只锁内容,不锁裁决 triage)。
 */
function assertContentWritable(f: Finding, action: string): void {
  if (f.submission === 'submitted')
    throw new Error(`这条 finding 已提交到 GitHub,内容已锁定,无法${action}对它的修改提案。`);
}

/**
 * 只拍这次应用真正改动过的字段旧值,避免撤销时把 reviewer 应用后的编辑一并回滚。
 */
function snapshotPatched(before: Finding, after: Finding): ProposalUpdateBefore {
  const snapshot: ProposalUpdateBefore = {};
  if (after.severity !== before.severity) snapshot.severity = before.severity;
  if (after.category !== before.category) snapshot.category = before.category;
  if (after.title !== before.title) snapshot.title = before.title;
  if (after.body !== before.body) snapshot.body = before.body;
  if (after.suggestion !== before.suggestion) snapshot.suggestion = before.suggestion;
  if (after.resolutionNote !== before.resolutionNote) snapshot.resolutionNote = before.resolutionNote;
  if (after.bodyRound !== before.bodyRound) snapshot.bodyRound = before.bodyRound;
  return snapshot;
}

/**
 * 提案(FindingProposal)的采纳 / 忽略 / 撤销编排。
 * finding 修改与提案落定保持同事务,所有事件在事务提交后统一外发。
 */
export class ProposalService {
  constructor(
    private readonly store: ReviewStore,
    private readonly forward: (e: ReviewEvent) => void,
  ) {}

  apply(reviewId: string, proposalId: string): FindingProposal {
    const p = this.requireProposal(reviewId, proposalId);
    if (p.status === 'applied') return p;

    const written = this.store.transaction(() => {
      if (p.kind === 'create') {
        const input = p.patch;
        const disc = this.store.getDiscussion(p.discussionId);
        const promotable = disc?.kind === 'user' && disc.file === input.file && disc.line != null;
        const finding = promotable
          ? this.store.promoteDiscussion(p.discussionId, {
              severity: input.severity,
              category: input.category ?? null,
              title: input.title,
              body: input.body,
              suggestion: input.suggestion ?? null,
            })
          : this.store.addFinding(reviewId, input, 'agent', undefined, 'followup');
        // 只在提案给了真实行号时改:line=0 在 setFindingAnchor 中表示脱锚降级为摘要
        if (promotable && input.line > 0 && finding.line !== input.line)
          this.store.setFindingAnchor(finding.id, input.line);
        const created = this.store.getFinding(finding.id) ?? finding;
        return {
          finding: created,
          discussion: this.store.getDiscussion(created.discussionId),
          proposal: this.resolveProposal(proposalId, 'applied', { findingId: created.id }),
        };
      }

      const before = this.store.getFinding(p.findingId);
      if (!before) throw new Error(`finding 不存在: ${p.findingId}`);
      if (p.kind === 'update') {
        assertContentWritable(before, '应用');
        this.store.updateFinding({ findingId: p.findingId, ...p.patch });
      } else {
        this.store.setTriage(
          p.findingId,
          p.kind === 'dismiss' ? 'dismiss' : 'open',
          p.kind === 'dismiss' ? p.patch.reason : null,
        );
      }
      const after = this.store.getFinding(p.findingId);
      const beforeSnapshot =
        p.kind === 'update'
          ? snapshotPatched(before, after ?? before)
          : { triage: before.triage, dismissReason: before.dismissReason, autoClosed: before.autoClosed };
      return {
        finding: after,
        discussion: null,
        proposal: this.resolveProposal(proposalId, 'applied', { before: beforeSnapshot }),
      };
    });
    return this.publish(reviewId, written);
  }

  skip(reviewId: string, proposalId: string): FindingProposal {
    const p = this.requireProposal(reviewId, proposalId);
    if (p.status === 'applied')
      throw new Error('该提案已应用,要收回改动请点「撤销」,不能直接标为已忽略。');
    const next = this.resolveProposal(proposalId, 'skipped');
    this.forward({ reviewId, type: 'finding-proposal', payload: next });
    return next;
  }

  undo(reviewId: string, proposalId: string): FindingProposal {
    const p = this.requireProposal(reviewId, proposalId);
    if (p.status !== 'applied' || p.kind === 'create' || !p.before || !p.findingId)
      throw new Error('该提案无法撤销');
    const written = this.store.transaction(() => {
      const current = this.store.getFinding(p.findingId);
      if (isProposalUndoBlocked(p, current))
        throw new Error('这条 finding 在应用之后又被改过,撤销会覆盖那次改动 —— 请手动调整。');
      if (p.kind === 'update') {
        if (current) assertContentWritable(current, '撤销');
        this.store.restoreFinding(p.findingId, p.before as ProposalUpdateBefore);
      } else {
        this.store.restoreTriage(p.findingId, p.before as ProposalTriageBefore);
      }
      return {
        finding: this.store.getFinding(p.findingId),
        discussion: null,
        proposal: this.resolveProposal(proposalId, 'skipped'),
      };
    });
    return this.publish(reviewId, written);
  }

  private requireProposal(reviewId: string, proposalId: string): FindingProposal {
    const p = this.store.getProposal(proposalId);
    if (!p) throw new Error(`提案不存在: ${proposalId}`);
    if (p.reviewId !== reviewId) throw new Error(`提案不属于本次审核: ${proposalId}`);
    return p;
  }

  private resolveProposal(
    proposalId: string,
    status: ProposalStatus,
    opts: { before?: ProposalBefore; findingId?: string } = {},
  ): FindingProposal {
    const next = this.store.setProposalStatus(proposalId, status, opts);
    if (!next) throw new Error(`提案不存在: ${proposalId}`);
    return next;
  }

  private publish(
    reviewId: string,
    written: { finding: Finding | null; discussion: Discussion | null; proposal: FindingProposal },
  ): FindingProposal {
    if (written.finding) this.forward({ reviewId, type: 'finding', payload: written.finding });
    if (written.discussion)
      this.forward({ reviewId, type: 'discussion', payload: written.discussion });
    this.forward({ reviewId, type: 'finding-proposal', payload: written.proposal });
    return written.proposal;
  }
}
