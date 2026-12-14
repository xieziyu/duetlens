import { memo, useMemo, useState, type ReactNode } from 'react';
import {
  AGENT_LABELS,
  INTENSITY_LABELS,
  VERDICT_LABELS,
  type Discussion,
  type Finding,
  type FindingProposal,
  type Message,
  type Review,
  type Severity,
  type Triage,
  type UiSettings,
} from '@shared/domain';
import type { DiffFile } from '@shared/diff';
import type { ReviewStartStage } from '@shared/ipc';
import { LensScanArt } from '../../components/LensScanArt';
import { StartSteps, type StartStep } from '../../components/StartProgress';
import type { ReplyStream } from '../../review/useReviewStream';
import { basename } from '../../utils/paths';
import type { UnsentDraft } from './Composer';
import { DiscussionTab } from './DiscussionTab';
import { OpenEditorButton } from './FileActions';
import { LaunchError } from './LaunchError';
import {
  currentResolution,
  currentVerdict,
  isFixedResolved,
  isNewThisRound,
  isSettled,
  isWontFixThisRound,
} from './rounds';
import { ScanActivityFeed } from './ScanActivity';
import type { Activity } from './scan-activity';
import { SEV_ORDER, SEV_TITLE } from './severity';
import { SummaryTab } from './SummaryTab';

export type RightTab = 'discussion' | 'findings' | 'summary';
export const RIGHT_TABS: RightTab[] = ['discussion', 'findings', 'summary'];

export interface RightPanelProps {
  tab: RightTab;
  onTab: (t: RightTab) => void;
  grouping: UiSettings['findingsGrouping'];
  findings: Finding[];
  discussions: Discussion[];
  messages: Record<string, Message[]>;
  review: Review | null;
  diff: DiffFile[];
  scanning: boolean;
  /** 这个范围还没机审过:Findings 栏摆「运行机审」而不是扫描/干净通过的结论 */
  unscanned: boolean;
  /** 看的是 PR 里的一个提交(而不是整个 PR);空态文案据此说清审的是哪一份 */
  scopePinned: boolean;
  /** 正在切到别的范围:此刻开跑会打在马上要被换掉的那一份上 */
  scanBlocked: boolean;
  scanSteps: StartStep[];
  scanStage: ReviewStartStage;
  scanStarting: boolean;
  scanError: string | null;
  onStartScan: () => Promise<void>;
  /** 扫描空态动画点亮的行数 = 已完成的阶段数 */
  scanLit: number;
  /** 本轮 agent 的动作流;扫描空态那块大空白就靠它说话 */
  activity: Activity[];
  roundStartedAt: number | null;
  scanCoverage: { covered: number; total: number } | null;
  currentRound: number;
  onPickFinding: (f: Finding) => void;
  onTriage: (finding: Finding, triage: Triage, reason?: string | null) => void;
  activeDiscussionId: string | null;
  onSelectDiscussion: (id: string) => void;
  awaitingReply: ReadonlySet<string>;
  streams: Record<string, ReplyStream[]>;
  onStopReply: (discussionId: string) => Promise<unknown>;
  replyFailure: Record<string, string>;
  unsent: UnsentDraft[];
  onRestoreUnsent: (d: UnsentDraft) => void;
  onComposerSend: (text: string) => void | Promise<void>;
  onComposerDraftChange: (hasDraft: boolean) => void;
  onStartGlobalDiscussion: () => Promise<string | null>;
  onJumpToCode: (d: Discussion) => void;
  ensureMessages: (id: string) => void;
  onPromote: (discussionId: string) => void;
  onClearMessages: (discussionId: string) => void;
  proposals: FindingProposal[];
  onApplyProposal: (proposalId: string) => Promise<unknown>;
  onSkipProposal: (proposalId: string) => Promise<unknown>;
  onUndoProposal: (proposalId: string) => Promise<unknown>;
  categoryFilter: string | null;
  onClearCategory: () => void;
  onPickCategory: (cat: string) => void;
  onOpenFile: (path: string) => void;
}

export function RightPanel({
  tab,
  onTab,
  grouping,
  findings,
  discussions,
  messages,
  review,
  diff,
  scanning,
  unscanned,
  scopePinned,
  scanBlocked,
  scanSteps,
  scanStage,
  scanStarting,
  scanError,
  onStartScan,
  scanLit,
  activity,
  roundStartedAt,
  scanCoverage,
  currentRound,
  onPickFinding,
  onTriage,
  activeDiscussionId,
  onSelectDiscussion,
  awaitingReply,
  streams,
  onStopReply,
  replyFailure,
  unsent,
  onRestoreUnsent,
  onComposerSend,
  onComposerDraftChange,
  onStartGlobalDiscussion,
  onJumpToCode,
  ensureMessages,
  onPromote,
  onClearMessages,
  proposals,
  onApplyProposal,
  onSkipProposal,
  onUndoProposal,
  categoryFilter,
  onClearCategory,
  onPickCategory,
  onOpenFile,
}: RightPanelProps) {
  const filtered = useMemo(
    () => (categoryFilter ? findings.filter((f) => (f.category ?? '未分类') === categoryFilter) : findings),
    [findings, categoryFilter],
  );
  const fixed = useMemo(
    () => filtered.filter((f) => isFixedResolved(f, currentRound)),
    [filtered, currentRound],
  );
  const wontFix = useMemo(
    () => filtered.filter((f) => isWontFixThisRound(f, currentRound) && f.triage !== 'dismiss'),
    [filtered, currentRound],
  );
  const droppedList = useMemo(
    () => filtered.filter((f) => f.triage === 'dismiss' && !isFixedResolved(f, currentRound)),
    [filtered, currentRound],
  );
  const shown = useMemo(
    () => filtered.filter((f) => !isSettled(f, currentRound) && f.triage !== 'dismiss'),
    [filtered, currentRound],
  );
  const groups = useMemo(() => {
    const diffPaths = new Set(diff.map((f) => f.path));
    const inDiff = shown.filter((f) => diffPaths.has(f.file));
    const absent = shown.filter((f) => !diffPaths.has(f.file));
    let main: { key: string; header: ReactNode; findings: Finding[] }[];
    if (grouping === 'file') {
      const byFile = new Map<string, Finding[]>();
      for (const f of inDiff) {
        const arr = byFile.get(f.file);
        if (arr) arr.push(f);
        else byFile.set(f.file, [f]);
      }
      main = [...byFile.entries()].map(([file, fs]) => ({
        key: file,
        header: <span className="fg-file mono">{file}</span>,
        findings: fs,
      }));
    } else {
      const bySev: Record<Severity, Finding[]> = { high: [], medium: [], low: [] };
      for (const f of inDiff) bySev[f.severity].push(f);
      main = SEV_ORDER.filter((sev) => bySev[sev].length > 0).map((sev) => ({
        key: sev,
        header: <span className={`sev sev-${sev}`}>{SEV_TITLE[sev]}</span>,
        findings: bySev[sev],
      }));
    }
    if (absent.length > 0) {
      main.push({
        key: '__absent__',
        header: <span className="fg-absent">◇ 文件不在改动内</span>,
        findings: absent,
      });
    }
    return main;
  }, [shown, grouping, diff]);
  const kept = shown.length;
  const dropped = droppedList.length;
  const coverage = useMemo(() => {
    let a = 0;
    let d = 0;
    for (const f of diff) {
      a += f.additions;
      d += f.deletions;
    }
    return { files: diff.length, additions: a, deletions: d };
  }, [diff]);

  return (
    <div className="right pane">
      <div className="tabs">
        {RIGHT_TABS.map((t) => (
          <button key={t} className={`tab${t === tab ? ' on' : ''}`} onClick={() => onTab(t)}>
            {t === 'discussion' ? 'Discussion' : t === 'findings' ? 'Findings' : 'Summary'}
            {t === 'discussion' && discussions.length > 0 && (
              <span className="tab-count">{discussions.length}</span>
            )}
            {t === 'findings' && findings.length > 0 && <span className="tab-count">{findings.length}</span>}
            {t === 'findings' && scanning && <span className="tab-spin" aria-hidden />}
          </button>
        ))}
      </div>

      {tab === 'findings' && (
        <div className="tab-body">
          {scanning && findings.length > 0 && (
            <div className="fscan-strip">
              <LensScanArt className="fss-art" lit={scanLit} />
              <div className="fss-text">
                <div className="fss-title">
                  {currentRound > 1 ? `第 ${currentRound} 轮复核中` : 'agent 通读改动中'}
                </div>
                <p className="fss-sub">
                  {currentRound > 1
                    ? '正在逐条复核既有结论并重扫最新改动,判定与新发现即刻更新在此。'
                    : '发现即刻出现在此,下面这些还不是最终清单。'}
                </p>
              </div>
            </div>
          )}
          {categoryFilter && (
            <div className="cat-filter">
              筛选 · <b>{categoryFilter}</b>
              <button className="cf-x" onClick={onClearCategory} title="清除筛选">
                ✕
              </button>
            </div>
          )}
          {shown.length === 0 && fixed.length === 0 && wontFix.length === 0 && droppedList.length === 0 &&
            (categoryFilter ? (
              <p className="empty-note">无 {categoryFilter} 分类的 findings。</p>
            ) : unscanned ? (
              <ScopeIdle
                review={review}
                pinned={scopePinned}
                blocked={scanBlocked}
                steps={scanSteps}
                stage={scanStage}
                starting={scanStarting}
                error={scanError}
                onRun={onStartScan}
              />
            ) : scanning ? (
              <div className="fscan">
                <LensScanArt className="fscan-art" lit={scanLit} />
                <div className="fscan-title">agent 通读改动中</div>
                <p className="fscan-sub">
                  发现即刻出现在此。不必等它跑完 —— 左侧 diff 全程可读,框选代码就能直接提问。
                </p>
                {activity.length > 0 && (
                  <div className="fs-feed">
                    <div className="ff-head">
                      <b>agent 在做什么</b>
                      <span className="ff-sp" />
                      {scanCoverage && scanCoverage.total > 0 && (
                        <span>
                          {scanCoverage.covered}/{scanCoverage.total} 改动文件已读
                        </span>
                      )}
                    </div>
                    <ScanActivityFeed activity={activity} since={roundStartedAt} />
                  </div>
                )}
              </div>
            ) : (
              <div className="findings-clean">
                <span className="fc-badge">✓</span>
                <div className="fc-title">未发现需要修复的问题</div>
                <div className="fc-sub">agent 已通读本次改动,没有报告 finding。</div>
                {coverage.files > 0 && (
                  <div className="fc-cover">
                    已覆盖 {coverage.files} 文件 · +{coverage.additions} −{coverage.deletions} · read-only sandbox
                  </div>
                )}
                <div className="fc-hint">
                  仍可在左侧点行内 ✎ 或框选代码批注:向 agent 提问,或就地记为 finding。
                </div>
              </div>
            ))}
          {kept + dropped > 0 && (
            <div className="fp-toolbar">
              <span className="fp-tally">
                保留 <b>{kept}</b> · 剔除 {dropped}
              </span>
            </div>
          )}
          {groups.map((g) => (
            <div key={g.key} className="fgroup">
              <div className="fg-head">
                {g.header}
                <span className="fg-n">{g.findings.length}</span>
                <span className="fg-line" />
              </div>
              {g.findings.map((f) => (
                <FindingRow
                  key={f.id}
                  finding={f}
                  currentRound={currentRound}
                  onPick={onPickFinding}
                  onTriage={onTriage}
                />
              ))}
            </div>
          ))}
          <FoldedGroup label="✓ 复核判定已修复" tone="fixed" findings={fixed}>
            {(f) => (
              <FindingRow
                key={f.id}
                finding={f}
                currentRound={currentRound}
                onPick={onPickFinding}
                onTriage={onTriage}
              />
            )}
          </FoldedGroup>
          <FoldedGroup label="◇ 作者已回应,未改动" tone="wontfix" findings={wontFix} defaultOpen>
            {(f) => (
              <FindingRow
                key={f.id}
                finding={f}
                currentRound={currentRound}
                onPick={onPickFinding}
                onTriage={onTriage}
              />
            )}
          </FoldedGroup>
          <FoldedGroup label="✕ 已剔除" tone="dropped" findings={droppedList}>
            {(f) => (
              <FindingRow
                key={f.id}
                finding={f}
                currentRound={currentRound}
                onPick={onPickFinding}
                onTriage={onTriage}
              />
            )}
          </FoldedGroup>
        </div>
      )}

      {tab === 'discussion' && (
        <DiscussionTab
          discussions={discussions}
          findings={findings}
          messages={messages}
          activeId={activeDiscussionId}
          onSelect={onSelectDiscussion}
          awaitingReply={awaitingReply}
          streams={streams}
          onStopReply={onStopReply}
          replyFailure={replyFailure}
          unsent={unsent}
          onRestoreUnsent={onRestoreUnsent}
          scanning={scanning}
          onSend={onComposerSend}
          onComposerDraftChange={onComposerDraftChange}
          onStartGlobal={onStartGlobalDiscussion}
          onJumpToCode={onJumpToCode}
          ensureMessages={ensureMessages}
          onPromote={onPromote}
          onClearMessages={onClearMessages}
          proposals={proposals}
          onApplyProposal={onApplyProposal}
          onSkipProposal={onSkipProposal}
          onUndoProposal={onUndoProposal}
        />
      )}
      {tab === 'summary' &&
        (unscanned ? (
          <div className="tab-body">
            <div className="scan-note">这个范围还没机审,运行之后 agent 会在这里写下总结。</div>
          </div>
        ) : scanning ? (
          <div className="tab-body">
            <div className="scan-note">
              <span className="pulse" /> 扫描完成后生成审核总结…
            </div>
          </div>
        ) : (
          <SummaryTab
            review={review}
            findings={findings}
            discussionCount={discussions.length}
            diff={diff}
            onPickCategory={onPickCategory}
            onOpenFile={onOpenFile}
          />
        ))}
    </div>
  );
}

function ScopeIdle({
  review,
  pinned,
  blocked,
  steps,
  stage,
  starting,
  error,
  onRun,
}: {
  review: Review | null;
  pinned: boolean;
  blocked: boolean;
  steps: StartStep[];
  stage: ReviewStartStage;
  starting: boolean;
  error: string | null;
  onRun: () => Promise<void>;
}): React.JSX.Element {
  return (
    <div className="scope-idle">
      <span className="si-ic">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
          <circle cx="12" cy="12" r="3.2" />
          <path d="M12 2.5v6.3M12 15.2v6.3" />
        </svg>
      </span>
      <div className="si-title">{pinned ? '这个提交还没有机审' : '整个 PR 还没有机审'}</div>
      <p className="si-sub">
        {pinned
          ? '目前只拉了它相对父提交的 diff。运行机审会带上 PR 的标题、描述与讨论,只审这一个提交;findings 单独归在这个范围下,可以单独提交。'
          : '目前只拉了这个 PR 的 diff。运行机审会通读整份改动并逐条上报 findings。'}
      </p>
      {starting ? (
        <div className="si-run">
          <StartSteps steps={steps} stage={stage} hint="启动后本轮机审在后台跑,不用守着这一栏" />
        </div>
      ) : (
        <button className="si-cta" onClick={() => void onRun()} disabled={blocked}>
          <span className="tri">▶</span> 运行机审
        </button>
      )}
      {error && (
        <div className="si-err">
          <LaunchError message={error} />
        </div>
      )}
      <div className="si-alt">
        或先自己看:在左侧 diff 上<b>框选提问</b>
      </div>
      <div className="si-cfg">
        <span>{INTENSITY_LABELS[review?.intensity ?? 'standard']}</span>
        {review && <span>{AGENT_LABELS[review.agent]}</span>}
        {review?.model && <span>{review.model}</span>}
        {review?.reasoningEffort && <span>{review.reasoningEffort}</span>}
        <span className="si-cfg-note">沿用整个 PR 的设置</span>
      </div>
    </div>
  );
}

function FoldedGroup({
  label,
  tone,
  findings,
  defaultOpen = false,
  children,
}: {
  label: string;
  tone: 'fixed' | 'wontfix' | 'dropped';
  findings: Finding[];
  defaultOpen?: boolean;
  children: (f: Finding) => React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  if (findings.length === 0) return null;
  return (
    <div className={`fgroup folded-group ${tone}`}>
      <button className="fg-head fg-toggle" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="fg-caret">{open ? '▾' : '▸'}</span>
        <span className={`fg-folded ${tone}`}>{label}</span>
        <span className="fg-n">{findings.length}</span>
        <span className="fg-line" />
      </button>
      {open && findings.map(children)}
    </div>
  );
}

const ORIGIN_LABEL: Record<Finding['origin'], string> = {
  agent: 'agent',
  manual: '你',
  promoted: '你 · 提升',
};

/** 右栏 Findings tab 单行:锚点导航 + triage(剔除/恢复)+ 复审轮次标记。 */
const FindingRow = memo(function FindingRow({
  finding: f,
  currentRound,
  onPick,
  onTriage,
}: {
  finding: Finding;
  currentRound: number;
  onPick: (f: Finding) => void;
  onTriage: (finding: Finding, triage: Triage, reason?: string | null) => void;
}) {
  const submitted = f.submission === 'submitted';
  const dismissed = f.triage === 'dismiss';
  const resolution = currentResolution(f, currentRound);
  const verdict = currentVerdict(f, currentRound);
  const isNew = isNewThisRound(f, currentRound);
  const fixedResolved = isFixedResolved(f, currentRound);
  const fixedRound = fixedResolved && f.lastSeenRound < currentRound ? f.lastSeenRound : null;
  const rowClass =
    'frow' +
    (submitted ? ' submitted' : dismissed ? ' dismissed' : ' kept') +
    (fixedResolved ? ' resolved' : '');
  const triage = (t: Triage) => (e: React.MouseEvent) => {
    e.stopPropagation();
    onTriage(f, t);
  };

  return (
    <div className={rowClass} onClick={() => onPick(f)} title="跳到 diff / 打开 discussion">
      <div className="fr-top">
        <span
          className={`sev sev-${f.severity}`}
          title={f.category ? `${SEV_TITLE[f.severity]} · ${f.category}` : undefined}
        >
          {SEV_TITLE[f.severity]}
          {f.category ? ` · ${f.category}` : ''}
        </span>
        {isNew && <span className="round-tag new">本轮新增</span>}
        {fixedResolved && (
          <span className="round-tag fixed">
            ✓ {fixedRound ? `第 ${fixedRound} 轮` : ''}已修复{dismissed ? ' · 自动剔除' : ''}
          </span>
        )}
        {resolution === 'still_present' && <span className="round-tag still">仍存在</span>}
        {resolution === 'wont_fix' && <span className="round-tag wontfix">◇ 作者已回应</span>}
        {verdict && <span className={`round-tag verdict ${verdict}`}>{VERDICT_LABELS[verdict]}</span>}
        <span className={`origin ${f.origin === 'agent' ? 'agent' : 'human'}`}>
          <span className="d" />
          {ORIGIN_LABEL[f.origin]}
        </span>
      </div>
      <div className="fr-title">{f.title}</div>
      {f.resolutionNote && (resolution || fixedResolved) && (
        <div className={`fr-note res${resolution === 'wont_fix' ? ' wontfix' : ''}`}>
          <span className="frn-lbl">{resolution === 'wont_fix' ? '作者' : '复核'}</span>
          {f.resolutionNote}
        </div>
      )}
      {verdict && f.verdictNote && (
        <div className={`fr-note verdict ${verdict}`}>
          <span className="frn-lbl">判据</span>
          {f.verdictNote}
        </div>
      )}
      {dismissed && f.dismissReason && !fixedResolved && (!resolution || f.dismissReason !== f.resolutionNote) && (
        <div className="fr-note reason">理由:{f.dismissReason}</div>
      )}
      <div className="fr-foot">
        <span className="mono anchor" title={`${f.file}:${f.line}`}>
          {basename(f.file)}:{f.line}
        </span>
        {f.suggestion && <span className="sugg-tag">◇ suggestion</span>}
        <div className="fr-actions">
          <OpenEditorButton path={f.file} line={f.line} />
          {dismissed ? (
            <button className="fr-restore" onClick={triage('open')}>
              ↩ 恢复
            </button>
          ) : (
            <span className="triage">
              {resolution === 'wont_fix' && (
                <button
                  className="t-accept"
                  onClick={(e) => {
                    e.stopPropagation();
                    onTriage(f, 'dismiss', f.resolutionNote ?? null);
                  }}
                  title="剔除此条,并把作者的说明记为剔除理由"
                >
                  ✓ 采纳
                </button>
              )}
              {submitted ? (
                <span className="subm">✓ 已提交</span>
              ) : (
                <button className="t-drop" onClick={triage('dismiss')}>
                  剔除
                </button>
              )}
            </span>
          )}
        </div>
      </div>
    </div>
  );
});
