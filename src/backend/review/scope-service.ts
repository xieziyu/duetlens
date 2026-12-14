import { scanDoneStatus, type Review } from '@shared/domain';
import { isSubmittable } from '@shared/github-review';
import type { ReviewScopes, ScopeState } from '@shared/ipc';
import { PR_COMMITS_CAP, type PrCommit } from '@shared/source-discovery';
import type { ReviewStore } from '../db/review-store';
import { createSource } from '../source/create-source';
import { listPrCommits } from '../source/source-discovery';

const SCOPE_COMMITS_TTL_MS = 60_000;

/**
 * PR 内的提交范围(commit scope)管理与提交列表缓存。
 */
export class ScopeService {
  readonly scopeCommits = new Map<string, { commits: PrCommit[]; at: number }>();

  constructor(private readonly store: ReviewStore) {}

  invalidate(reviewId: string): void {
    this.scopeCommits.delete(reviewId);
  }

  async listScopes(parentId: string): Promise<ReviewScopes> {
    const parent = this.requireContainer(parentId);
    const commits = await this.prCommitsOf(parent);
    const byHead = new Map(this.store.listChildren(parentId).map((c) => [c.headRef ?? '', c]));
    return {
      pr: this.scopeStateOf(parent),
      commits: commits.map((commit) => {
        const child = byHead.get(commit.oid);
        return {
          commit,
          ...(child
            ? this.scopeStateOf(child)
            : {
                reviewId: null,
                status: null,
                currentRound: null,
                findingCount: 0,
                submittableCount: 0,
                submittedCount: 0,
              }),
        };
      }),
      capped: commits.length >= PR_COMMITS_CAP,
    };
  }

  async openScope(parentId: string, sha: string): Promise<Review> {
    const parent = this.requireContainer(parentId);
    const existing = this.store.getChildByHead(parentId, sha);
    if (existing) {
      this.store.setActiveScope(parentId, sha);
      return existing;
    }
    const source = createSource({
      source: 'github-pr',
      ref: parent.sourceRef,
      headRef: sha,
      repoPath: parent.repoPath ?? '',
    });
    let child: Review | undefined;
    try {
      const prepared = await source.prepare();
      const rawDiff = await source.getDiff();
      const raced = this.store.getChildByHead(parentId, sha);
      if (raced) {
        this.store.setActiveScope(parentId, sha);
        return raced;
      }
      child = this.store.createReview({
        source: parent.source,
        sourceRef: parent.sourceRef,
        baseRef: null,
        headRef: sha,
        parentReviewId: parentId,
        repoPath: parent.repoPath,
        title: prepared.title,
        agent: parent.agent,
        model: parent.model,
        reasoningEffort: parent.reasoningEffort,
        intensity: parent.intensity,
        currentRound: 0,
        status: scanDoneStatus(parent.source),
      });
      this.store.setDiff(child.id, rawDiff);
      this.store.setActiveScope(parentId, sha);
      return child;
    } catch (e) {
      if (child) this.store.deleteReview(child.id);
      throw e;
    } finally {
      await source.dispose().catch(() => undefined);
    }
  }

  scopePending(reviewId: string): number {
    return this.store
      .listChildren(reviewId)
      .reduce(
        (n, c) => n + this.store.listFindings(c.id).filter((f) => isSubmittable(f, c.currentRound)).length,
        0,
      );
  }

  private scopeStateOf(review: Review): ScopeState {
    const findings = this.store.listFindings(review.id);
    return {
      reviewId: review.id,
      status: review.status,
      currentRound: review.currentRound,
      findingCount: findings.length,
      submittableCount: findings.filter((f) => isSubmittable(f, review.currentRound)).length,
      submittedCount: findings.filter((f) => f.submission === 'submitted').length,
    };
  }

  private async prCommitsOf(parent: Review): Promise<PrCommit[]> {
    const hit = this.scopeCommits.get(parent.id);
    if (hit && Date.now() - hit.at < SCOPE_COMMITS_TTL_MS) return hit.commits;
    const commits = await listPrCommits(parent.sourceRef, parent.repoPath ?? undefined);
    this.scopeCommits.set(parent.id, { commits, at: Date.now() });
    return commits;
  }

  private requireContainer(reviewId: string): Review {
    const review = this.store.getReview(reviewId);
    if (!review) throw new Error(`review 不存在: ${reviewId}`);
    if (review.source !== 'github-pr') throw new Error('只有 GitHub PR 的审核才有提交范围可切换');
    if (review.parentReviewId) throw new Error('这已经是一个提交范围,不能再往下分');
    if (review.headRef) throw new Error('这条审核发起时就钉死在一个提交上,没有整个 PR 的范围');
    return review;
  }
}
