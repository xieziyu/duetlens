/**
 * 预览用 fixture:在纯浏览器里 stub `window.duetlens`,喂静态 diff/findings,
 * 让真实 React 组件 + 真实 CSS 脱离 Electron 渲染,便于视觉自查(截图/双主题)。
 * 仅 preview 入口引用,不进 app 打包路径。
 */
import { parseUnifiedDiff } from '@shared/diff';
import type { AgentEvent } from '@shared/agent-events';
import { MCP_TOOL } from '@shared/mcp-contract';
import { FOLLOWUP_REPLY_FAILED_CODE } from '@shared/ipc';
import { EDITOR_IDS } from '@shared/editor';
import type {
  BusyReview,
  CompletionNotice,
  DuetlensApi,
  RecentReview,
  ReviewEvent,
  ReviewStartProgress,
  ReviewStartStage,
} from '@shared/ipc';
import { PR_COMMITS_CAP, type GitButlerStatus, type PrCommit, type PrSummary } from '@shared/source-discovery';
import { isStillPresent, scanDoneStatus } from '@shared/domain';
import { hasAnchor, isSubmittable } from '@shared/github-review';
import type { Discussion, Finding, FindingProposal, Message, ProposalUpdateBefore, ProposalUpdatePatch, Review, ReviewRound, ReviewUiState, UiSettings } from '@shared/domain';
import { mergeLayers } from '@shared/prompt';
import { readThemeQuery } from '../settings/SettingsProvider';
import { APP_VERSION } from '@shared/version';
import type { UpdateStatus } from '@shared/update';

/** 预览用的追问回复正文:含粗体、行内代码与围栏块,专为自查流式期的 markdown 抖动。 */
const REPLY_TEXT = [
  '这段改动把顺序循环换成了 `spawn` 并发,**进度计数因此不再安全**:',
  '',
  '- `counter.set(counter.get() + 1)` 是读-改-写三步,并发下会互相覆盖;',
  '- `run` 在 `spawn` 之后立刻返回,调用方拿到的 `Result` 早于实际编码完成。',
  '',
  '建议改成原子累加,并让 `run` 等齐所有分段:',
  '',
  '```ts',
  'const counter = new AtomicCell(0);',
  'await Promise.all(segments.map((seg) => this.encode(seg).then(() => counter.inc())));',
  '```',
  '',
  '这样每段完成时的增量上报仍然成立,而总数不会丢。',
].join('\n');

const UPDATE_FIXTURES: Record<string, UpdateStatus> = {
  unsupported: { phase: 'unsupported' },
  checking: { phase: 'checking' },
  current: { phase: 'current' },
  downloading: { phase: 'downloading', version: '0.2.0', percent: 42 },
  ready: { phase: 'ready', version: '0.2.0' },
  error: { phase: 'error', message: 'net::ERR_INTERNET_DISCONNECTED' },
};
import type { EditablePromptLayer, PromptSectionKey, ReviewPromptView } from '@shared/prompt';

/** 预览用 src/pipeline.ts 新侧全文(供展开 diff 外上下文自查);行 14–24 为 hunk 覆盖区。 */
const PIPELINE_SRC =
  Array.from({ length: 13 }, (_, i) => `// line ${i + 1} — imports & setup above the change`).join('\n') +
  '\n' +
  Array.from({ length: 11 }, (_, i) => `  /* hunk line ${i + 14} (covered by diff) */`).join('\n') +
  '\n' +
  Array.from({ length: 32 }, (_, i) => `  // line ${i + 25} — helpers & exports below the change`).join('\n') +
  '\n';

const RAW_DIFF = `diff --git a/src/pipeline.ts b/src/pipeline.ts
index 1111111..2222222 100644
--- a/src/pipeline.ts
+++ b/src/pipeline.ts
@@ -14,9 +14,11 @@ export class Pipeline {
   async run(job: Job): Promise<Result> {
     const segments = this.split(job);
-    let done = 0;
+    const counter = new Cell(0);
     for (const seg of segments) {
-      await this.encode(seg);
-      done += 1;
+      this.spawn(async () => {
+        await this.encode(seg);
+        counter.set(counter.get() + 1); // track progress
+      });
     }
     return this.finish();
   }
diff --git a/src/worker.rs b/src/worker.rs
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/worker.rs
@@ -0,0 +1,7 @@
+use std::sync::Arc;
+
+pub fn spawn_worker(n: usize) -> Arc<Worker> {
+    let w = Arc::new(Worker::new(n));
+    w.start();
+    w
+}
diff --git a/src/renderer/screens/review/tree.ts b/src/renderer/screens/review/tree.ts
index 8888888..9999999 100644
--- a/src/renderer/screens/review/tree.ts
+++ b/src/renderer/screens/review/tree.ts
@@ -1,3 +1,4 @@
 export const depth = 4;
-export const compact = false;
+export const compact = true;
+// 嵌套够深的一条,用来自查目录树的单链压缩与缩进导引线
diff --git a/src/renderer/components/KbdHelp.tsx b/src/renderer/components/KbdHelp.tsx
index aaaaaaa..bbbbbbb 100644
--- a/src/renderer/components/KbdHelp.tsx
+++ b/src/renderer/components/KbdHelp.tsx
@@ -1,2 +1,3 @@
 export const rows = [];
+export const more = true;
diff --git a/styles/app.css b/styles/app.css
index 4444444..5555555 100644
--- a/styles/app.css
+++ b/styles/app.css
@@ -1,4 +1,6 @@
 .btn {
-  color: red;
+  color: var(--accent);
+  padding: 4px 8px;
+  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06), 0 2px 8px rgba(0, 0, 0, 0.08), inset 0 0 0 1px color-mix(in oklab, var(--accent) 24%, transparent); /* 够长的一行,用来自查横滚下行号与行内 ＋ 是否还够得着 */
 }
diff --git a/src/legacy.ts b/src/legacy.ts
deleted file mode 100644
index 6666666..0000000
--- a/src/legacy.ts
+++ /dev/null
@@ -1,3 +0,0 @@
-export const legacy = true;
-// dropped in this change
-export default legacy;
diff --git a/src/oldname.ts b/src/newname.ts
similarity index 100%
rename from src/oldname.ts
rename to src/newname.ts
diff --git a/assets/logo.png b/assets/logo.png
new file mode 100644
index 0000000..7777777
Binary files /dev/null and b/assets/logo.png differ
`;

/**
 * 「PR 在审核后又推进过」的最新 diff:pipeline.ts 的 hunk 整体下移,原先 16/19/20 行的锚点
 * 全部落空 —— 提交屏现拉最新 diff 才能定位到这些失效锚点(照快照判会以为一切正常)。
 */
const RAW_DIFF_MOVED = RAW_DIFF.replace('@@ -14,9 +14,11 @@', '@@ -30,9 +30,11 @@');

const now = Date.now();

const SUMMARY_MODE = new URLSearchParams(window.location.search).get('summary');

/** `?entry-state=commits-error` 的一次性失败闸:只第一次抛,重试即成功。 */
let commitsErrorSpent = false;

/** 被钉住的那个 commit(?commit-scope):顶栏 chip 与历史短 sha 都认它。 */
const PINNED_SHA = '9f3c1ad7e2b4508cd1f0a6e8b7c4d2319ae5f60b';
const COMMIT_SCOPE = new URLSearchParams(window.location.search).has('commit-scope');

/**
 * `?scope=idle|fetching|scanning|done` —— review 屏直接落在「PR 里某个提交范围」的那一档。
 *
 * demo 这条因此变成 **PR 容器**(headRef 为空、可切范围)。子行与容器在这里共用同一份
 * demo 数据、只调轮次/状态/findings:预览要验的是屏上那几个分支(chip 文案、未机审空态、
 * 状态栏胶囊、CTA 槽位),它们都只读这几个字段;真后端会给一条 id 不同的子 review。
 */
const SCOPE_MODE = new URLSearchParams(window.location.search).get('scope');

const REVIEW: Review = {
  id: 'demo',
  // 本地分支 source:无 PR 可提交,终点走导出 Markdown(便于自查导出屏)。
  // ?commit-scope 例外:钉 commit 只存在于 github-pr,来源得跟着换,否则那枚 chip 挂在
  // 一个根本不可能有 headRef 的 review 上,自查到的就不是真实组合。
  source: COMMIT_SCOPE || SCOPE_MODE ? 'github-pr' : 'local-branch',
  sourceRef: COMMIT_SCOPE || SCOPE_MODE ? 'xieziyu/podcast-go#482' : 'feat/streaming-transcode',
  // 非默认 base:顶栏那枚 ← chip 只在这种情况下出,fixture 里得有一份才看得见
  baseRef: 'release/2.0',
  // ?commit-scope 钉一个假 sha:顶栏 @sha chip 与「仅审这一个提交」只在这种 review 上出现。
  // ?scope= 反过来必须留空 —— 容器行钉死在某个 commit 上就没有「整个 PR」这一档了
  headRef: COMMIT_SCOPE && !SCOPE_MODE ? PINNED_SHA : null,
  parentReviewId: null,
  repoPath: '/Users/dev/podcast-go',
  agent: 'codex',
  agentSessionId: 'thread-demo',
  model: 'gpt-5.6-sol',
  reasoningEffort: 'high',
  intensity: 'adversarial',
  title: SCOPE_MODE
    ? '#482 · feat: streaming transcode pipeline'
    : COMMIT_SCOPE
      ? '#482 @9f3c1ad · fix: guard nil encoder on cutover'
      : 'feat/streaming-transcode · feat: streaming transcode pipeline',
  status: 'completed',
  summaryBody: '本次改动引入并发编码管线,整体方向合理,但并发计数存在数据竞争,需修正。',
  summaryFiles: [
    {
      path: 'src/worker.rs',
      note: '并发计数与 channel 关闭时序改动大,静态读不出竞态,建议人工推一遍或加压测。',
    },
    {
      path: 'src/shared/config.ts',
      note: '改了对外默认值,影响面取决于调用方,需确认没有依赖旧默认的部署。',
    },
  ],
  // ?summary=stale 留在第 1 轮(重跑后 agent 漏写);?summary=legacy 无轮次(旧版人工写的)
  summaryRound: SUMMARY_MODE === 'legacy' ? null : SUMMARY_MODE === 'stale' ? 1 : 2,
  currentRound: 2,
  createdAt: now,
  updatedAt: now,
};

// 列表行不跟着 ?commit-scope 走:那个开关是给 review 屏用的,让它渗进每一行会把
// 「只有钉住 commit 的那条才显示短 sha」这个判据糊掉。要显示的那条自己写 headRef。
const RECENT_BASE: Review = { ...REVIEW, headRef: null };

/**
 * 一条**提交范围子行**。用来验「通知里的 reviewId 是子行」那条路:`?open=demo-scope` 应当
 * 复用容器 demo 那枚 tab(而不是另开一枚以子行为身份的),并把屏落到它的 headRef 上。
 * 内容仍共用 demo 那份数据 —— 这里要验的是身份归属,不是两份真 diff。
 */
export const SCOPE_CHILD_ID = 'demo-scope';
const SCOPE_CHILD_SHA = '4e5f6a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d5';

// 入口「最近的审核」/ 历史屏列表 fixture(覆盖三来源 × 状态 × 时间分桶)
// r1 下挂了两个提交范围:元信息行的「含 N 个提交范围」只有这种行才出现
const RECENT_REVIEWS: RecentReview[] = [
  { ...RECENT_BASE, id: 'r1', source: 'github-pr', sourceRef: 'xieziyu/podcast-go#482', title: '#482 · feat: streaming transcode', status: 'reviewing', findingCount: 3, discussionCount: 2, scopeCount: 2, scanningScopeCount: 0, submittedCount: 0, currentRound: 1, summaryRound: 1, updatedAt: now - 23 * 60_000 },
  // 只建了容器、还没机审的一条(current_round = 0):状态字该是「未机审」而不是脉冲的「审核中」
  { ...RECENT_BASE, id: 'r0', source: 'github-pr', sourceRef: 'xieziyu/podcast-go#486', title: '#486 · perf: reuse encoder pool across segments', status: 'reviewing', findingCount: 0, discussionCount: 0, scopeCount: 1, scanningScopeCount: 1, submittedCount: 0, currentRound: 0, summaryRound: null, summaryBody: null, updatedAt: now - 6 * 60_000 },
  // 钉住单个 commit 的一条:历史屏与「最近的审核」的元信息行该多出一枚 mono 短 sha
  { ...RECENT_BASE, id: 'r2', source: 'github-pr', sourceRef: 'xieziyu/podcast-go#479', headRef: PINNED_SHA, title: '#479 @9f3c1ad · fix: guard nil encoder on cutover', status: 'submitted', findingCount: 5, discussionCount: 0, scopeCount: 0, scanningScopeCount: 0, submittedCount: 4, updatedAt: now - 5 * 3600_000 },
  { ...RECENT_BASE, id: 'r3', source: 'local-branch', sourceRef: 'fix/feed-encoding-for-legacy-clients', title: 'fix/feed-encoding-for-legacy-clients · fix: keep latin-1 feed output for legacy clients', repoPath: '/Users/dev/podcast-go', status: 'completed', findingCount: 0, discussionCount: 0, scopeCount: 0, scanningScopeCount: 0, submittedCount: 0, currentRound: 1, summaryRound: 1, updatedAt: now - 26 * 3600_000 },
  { ...RECENT_BASE, id: 'r4', source: 'gitbutler-vbranch', sourceRef: 'virtual/api-cleanup', title: 'GitButler · virtual/api-cleanup', repoPath: '/Users/dev/duetlens', status: 'completed', findingCount: 2, discussionCount: 1, scopeCount: 0, scanningScopeCount: 0, submittedCount: 0, updatedAt: now - 4 * 86_400_000 },
  { ...RECENT_BASE, id: 'r5', source: 'github-pr', sourceRef: 'xieziyu/duetlens#471', title: '#471 · refactor: extract prompt resolver into shared', repoPath: null, status: 'submitted', findingCount: 8, discussionCount: 0, scopeCount: 0, scanningScopeCount: 0, submittedCount: 6, currentRound: 1, summaryRound: 1, updatedAt: now - 10 * 86_400_000 },
  { ...RECENT_BASE, id: 'r6', source: 'local-branch', sourceRef: 'fix/transcode-timeout', repoPath: '/Users/dev/podcast-go', title: 'fix/transcode-timeout · fix: raise transcode timeout to 5m', status: 'failed', findingCount: 1, discussionCount: 0, scopeCount: 0, scanningScopeCount: 0, submittedCount: 0, updatedAt: now - 17 * 86_400_000 },
  // 距 30 天保留期只剩 3 天:历史屏的临期标记只有这种行才出现,没有它就自查不到
  { ...RECENT_BASE, id: 'r7', source: 'github-pr', sourceRef: 'xieziyu/podcast-go#440', title: '#440 · chore: bump ffmpeg to 7.1', status: 'completed', findingCount: 2, discussionCount: 0, scopeCount: 0, scanningScopeCount: 0, submittedCount: 0, currentRound: 1, summaryRound: 1, updatedAt: now - 27 * 86_400_000 },
];

// 满载提示 fixture:正在跑的会话(?busy=1..4)
const BUSY_REVIEWS: BusyReview[] = [
  { reviewId: 'r1', title: 'feat: streaming transcode', sourceRef: 'xieziyu/podcast-go#482', source: 'github-pr', round: 1, scanning: true },
  { reviewId: 'r2', title: 'fix: episode duration off-by-one on live cutover', sourceRef: 'xieziyu/podcast-go#479', source: 'github-pr', round: 2, scanning: true },
  { reviewId: 'r3', title: 'fix/feed-encoding', sourceRef: 'fix/feed-encoding', source: 'local-branch', round: 1, scanning: true },
  { reviewId: 'r4', title: 'virtual/api-cleanup', sourceRef: 'virtual/api-cleanup', source: 'gitbutler-vbranch', round: 3, scanning: false },
];

// GitHub「从最近 open PR 选择」列表 fixture
const OPEN_PRS: PrSummary[] = [
  { number: 482, title: 'feat: streaming transcode', author: 'ryan', additions: 188, deletions: 41, updatedAt: new Date(now - 2 * 3600_000).toISOString() },
  { number: 479, title: 'fix: episode duration off-by-one on live cutover', author: 'mia', additions: 24, deletions: 9, updatedAt: new Date(now - 5 * 3600_000).toISOString() },
  { number: 475, title: 'refactor: extract feed builder into module', author: 'ryan', additions: 310, deletions: 212, updatedAt: new Date(now - 26 * 3600_000).toISOString() },
];

// PR 内 commit 列表 fixture(旧→新,与 GitHub commits 页同序)。含一条 merge commit:
// 那一行要出 merge 标记,是选择器上唯一需要劝阻的候选
const PR_COMMITS: PrCommit[] = [
  { oid: 'c1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4', headline: 'feat(encoder): add streaming pipeline skeleton', author: 'ryan', committedDate: new Date(now - 52 * 3600_000).toISOString(), isMerge: false },
  { oid: 'd2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5', headline: 'feat(encoder): wire backpressure into the worker pool', author: 'ryan', committedDate: new Date(now - 48 * 3600_000).toISOString(), isMerge: false },
  { oid: 'e3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6', headline: "Merge branch 'main' into feat/streaming-transcode", author: 'ryan', committedDate: new Date(now - 30 * 3600_000).toISOString(), isMerge: true },
  { oid: 'f4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7', headline: 'test(encoder): cover the cutover race', author: 'mia', committedDate: new Date(now - 26 * 3600_000).toISOString(), isMerge: false },
  { oid: PINNED_SHA, headline: 'fix: guard nil encoder on cutover', author: 'mia', committedDate: new Date(now - 4 * 3600_000).toISOString(), isMerge: false },
];

/**
 * `?scope=` 那一档用的提交列表(7 条,旧→新):三种范围状态各有一行 ——
 * 未机审 / 已有 findings / 已提交,切换器的状态点与徽标只有这样才验得全。
 */
const SCOPE_COMMITS: { oid: string; headline: string; author: string; hoursAgo: number; round: number; findings: number; submitted: number }[] = [
  { oid: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4', headline: 'refactor(source): extract pr commit listing', author: 'xieziyu', hoursAgo: 72, round: 0, findings: 0, submitted: 0 },
  { oid: '4e5f6a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d5', headline: 'feat(source): fetch single commit diff via gh api', author: 'xieziyu', hoursAgo: 70, round: 1, findings: 2, submitted: 0 },
  { oid: PINNED_SHA, headline: 'fix: guard nil encoder on cutover', author: 'xieziyu', hoursAgo: 48, round: 0, findings: 0, submitted: 0 },
  { oid: 'b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f7a8b', headline: 'test(spike): cover pinned commit after force-push', author: 'xieziyu', hoursAgo: 46, round: 0, findings: 0, submitted: 0 },
  { oid: 'c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0', headline: 'docs(design): note commit scope in ui.md', author: 'xieziyu', hoursAgo: 20, round: 0, findings: 0, submitted: 0 },
  { oid: 'd4e5f6a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d', headline: 'fix(entry): keep whole-pr default when list fails', author: 'xieziyu', hoursAgo: 18, round: 2, findings: 1, submitted: 1 },
  { oid: 'e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6', headline: 'chore: bump codex target version', author: 'xieziyu', hoursAgo: 5, round: 0, findings: 0, submitted: 0 },
];

/**
 * 长列表用的假 sha。**要长得像真的** —— 规整的 `1010101…` 会让「短 sha 认不认得出」这个
 * 判断在自查里失真:真实候选之间只差几个乱序字符,规整值看着一眼可辨。
 */
function fakeOid(i: number): string {
  let h = (i + 1) * 2654435761;
  let out = '';
  while (out.length < 40) {
    h = (h * 1103515245 + 12345) >>> 0;
    out += h.toString(16).padStart(8, '0');
  }
  return out.slice(0, 40);
}

function mkFinding(p: Partial<Finding> & Pick<Finding, 'id' | 'severity' | 'title' | 'file' | 'line'>): Finding {
  return {
    reviewId: 'demo',
    discussionId: `d-${p.id}`,
    origin: 'agent',
    category: null,
    body: '',
    suggestion: null,
    anchorDropped: false,
    triage: 'open',
    dismissReason: null,
    submission: 'unsubmitted',
    submittedUrl: null,
    submittedRound: null,
    round: 1,
    bodyRound: 1,
    lastSeenRound: 1,
    resolution: null,
    resolutionNote: null,
    autoClosed: false,
    originTurn: 'scan',
    verdict: null,
    verdictNote: null,
    verdictTurn: null,
    verdictRound: null,
    createdAt: now,
    updatedAt: now,
    ...p,
  };
}

const FINDINGS: Finding[] = [
  mkFinding({
    id: 'f1',
    severity: 'high',
    category: 'Correctness',
    title: 'Cell 跨 spawn 共享导致数据竞争',
    body: 'Cell<usize> 不是线程安全的,不能跨 spawn 共享;每个 task 在独立线程执行,counter.set 无原子性也不满足 Sync。用 Arc<AtomicUsize> + fetch_add(1, Ordering::Relaxed) 替代。',
    file: 'src/pipeline.ts',
    line: 20,
    lastSeenRound: 2,
    resolution: 'still_present',
    resolutionNote: '第 2 轮复核:counter 仍是 Cell,未改。',
    suggestion: 'const counter = new AtomicCounter(0);\n// in task:\ncounter.increment();',
  }),
  mkFinding({
    id: 'f2',
    severity: 'medium',
    category: 'Naming',
    title: 'counter 命名可更贴合语义',
    body: '这里统计的是已完成分片数,建议命名为 completedCount,与相邻的 done 语义对齐。',
    file: 'src/pipeline.ts',
    line: 16,
    lastSeenRound: 2,
    resolution: 'fixed',
    resolutionNote: '第 2 轮已改名为 completedCount。',
    // 判定已修复即自动结案(见 rerun.md),故 fixture 也是剔除态
    triage: 'dismiss',
    dismissReason: '第 2 轮复核判定已修复',
    autoClosed: true,
  }),
  mkFinding({
    id: 'f3',
    severity: 'low',
    category: 'Complexity',
    title: 'padding 建议用 spacing token',
    body: '硬编码 4px 8px,项目已有 --space-* 变量,建议改用 token 保持一致。',
    file: 'styles/app.css',
    line: 3,
    triage: 'dismiss',
    dismissReason: '这套样式将随设计系统一并替换,本次不改。',
  }),
  mkFinding({
    id: 'f4',
    severity: 'medium',
    category: 'Architecture',
    title: 'Worker 生命周期未定义(off-diff)',
    body: '新增 spawn_worker 未定义 Worker 的停止/回收路径;锚点在未展开区,以 off-diff 提出。',
    file: 'src/worker.rs',
    line: 99,
    round: 2,
    lastSeenRound: 2,
    // 对抗档自检判它不成立:严重度与去留一个都没动,只多出一枚徽标与一段判据
    verdict: 'refuted',
    verdictNote: 'src/worker.rs:142 的 Drop impl 已经 join 了线程句柄,回收路径是有的。',
    verdictTurn: 'selfcheck',
    verdictRound: 2,
    originTurn: 'scan',
  }),
  mkFinding({
    id: 'f5',
    severity: 'medium',
    category: 'Type Safety',
    title: '调试脚本用 cast 伪造外部 JSON 的运行时形状',
    body: '`--file` 内容来自外部文件,却用类型断言直接宣称 JSON 一定含两个 string 字段。',
    file: 'src/scripts/decrypt.ts',
    line: 20,
    submission: 'submitted',
    submittedUrl: 'https://github.com/acme/repo/pull/1#pullrequestreview-1',
    lastSeenRound: 2,
    resolution: 'wont_fix',
    resolutionNote: '纯联调,手动调试脚本,可忽略。',
  }),
  mkFinding({
    id: 'f6',
    severity: 'medium',
    category: 'Correctness',
    title: '拒绝不可比较的 appVersion 配置',
    body: 'appVersion 比较未校验格式,非法值被静默视为相等;文件不在本次改动内,agent 顺 import 读到并 off-diff 提出。',
    file: 'src/shared/config.ts',
    line: 42,
    // 已在提交屏降级为摘要条目:锚点不在 diff 新增侧,作为 inline 会让整份被 422 拒
    anchorDropped: true,
  }),
  // 第 1 轮就提交给 author、第 2 轮复核仍存在 —— 提交屏据此追发一条带复核说明的评论
  mkFinding({
    id: 'f7',
    severity: 'high',
    category: 'Error Handling',
    title: '重试循环吞掉最后一次错误',
    body: '重试耗尽后返回 null,调用方无从区分"没结果"与"全部失败",线上排查只能靠猜。',
    file: 'src/pipeline.ts',
    line: 33,
    submission: 'submitted',
    submittedUrl: 'https://github.com/acme/repo/pull/1#pullrequestreview-1',
    submittedRound: 1,
    lastSeenRound: 2,
    resolution: 'still_present',
    resolutionNote: '第 2 轮复核:加了日志,但仍旧返回 null —— 调用方拿到的信息没变,问题照旧。',
  }),
];

const ROUNDS: ReviewRound[] = [
  {
    reviewId: 'demo', round: 1, agentSessionId: 'thread-demo-1', headSha: '3f9a1c2e5b7d',
    status: 'done', note: null, newFindings: 3, fixedCount: 0, suppressedCount: 0,
    errorMessage: null, errorKind: null, changedFiles: [], codeChanged: false,
    startedAt: now - 3 * 3600_000, endedAt: now - 3 * 3600_000 + 210_000,
  },
  {
    reviewId: 'demo', round: 2, agentSessionId: 'thread-demo-2', headSha: 'a41d80b6cc02',
    status: 'done', note: '作者说已修了并发那条,重点复核。', newFindings: 1, fixedCount: 1, suppressedCount: 2,
    errorMessage: null, errorKind: null,
    changedFiles: ['src/renderer/screens/EntryScreen.tsx'], codeChanged: true,
    startedAt: now - 25 * 60_000, endedAt: now - 21 * 60_000,
  },
];

/** `?round=failed` 的收尾态:复现"上游 503,codex 自行重试 5 次仍失败"这类最常见的失败。 */
const FAILED_ROUND: ReviewRound = {
  ...ROUNDS[1],
  status: 'failed',
  newFindings: 0,
  fixedCount: 0,
  errorMessage:
    'unexpected status 503 Service Unavailable: Service Unavailable, url: https://chatgpt.com/backend-api/codex/responses, cf-ray: a20a2f1fcec6ce22-SIN, auth error: 503, auth error code: biscuit_baker_service_me_circuit_open',
  errorKind: 'server-overloaded',
  endedAt: now - 21 * 60_000,
};

/**
 * 多 tab 自查(`?tabs=demo,r1,r2`)按 id 取到的那条 review。没有它,几枚 tab 顶着同一个标题、
 * 同一枚状态点,连有没有切过去都看不出来。内容(findings / 讨论 / diff)仍共用同一份 demo 数据 ——
 * 这里要的是「两枚 tab 不一样」,不是两份真数据。
 */
function recentReviewOf(id: string): Review | null {
  return RECENT_REVIEWS.find((r) => r.id === id) ?? null;
}

/**
 * 轮次履历按这条 review 的 currentRound 截断,并让末轮与 status 对齐 —— 否则轮次角标写第 1 轮、
 * 时间线却摊着第 2 轮,或状态点说失败而当前轮显示跑完了,屏上自相矛盾。
 */
function roundsOf(r: Review): ReviewRound[] {
  const list = ROUNDS.slice(0, Math.max(1, Math.min(ROUNDS.length, r.currentRound))).map((x) => ({
    ...x,
    reviewId: r.id,
  }));
  if (r.status === 'failed')
    list[list.length - 1] = { ...FAILED_ROUND, reviewId: r.id, round: list.length };
  return list;
}

const DISCUSSIONS: Discussion[] = [
  ...FINDINGS.map((f) => ({
    id: f.discussionId,
    reviewId: 'demo',
    kind: 'finding' as const,
    origin: f.origin,
    file: f.file,
    line: f.line,
    lineEnd: null,
    createdAt: now,
  })),
  // 一条用户发起的 discussion,便于自查「⬆ 转为 finding」提升流程
  {
    id: 'd-user-seed',
    reviewId: 'demo',
    kind: 'user',
    origin: 'manual',
    file: 'src/pipeline.ts',
    line: 19,
    lineEnd: null,
    createdAt: now,
  },
];

/**
 * `?restore=demo,r1`:模拟「上次开着这几枚 tab」的记录,走真实的冷启动恢复路径
 * (main.tsx 此时不传 initialTabs,由 App 自己去核对哪几条还在)。缺省为空 ——
 * 有 `?tabs=` 时从这里再塞一份只会盖掉它。
 */
const restoreIds = (new URLSearchParams(window.location.search).get('restore') ?? '')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean);

// 刻意用非默认栏宽,便于自查「启动即从 ui_settings 应用」而非用组件默认值
const UI_SETTINGS: UiSettings = {
  openReviewIds: restoreIds,
  activeReviewId: restoreIds[0] ?? '',
  dataMode: 'dark',
  dataTheme: 'duetlens',
  leftWidth: 300,
  rightWidth: 420,
  defaultTab: 'findings',
  defaultDiffView: 'unified',
  defaultEditor: null,
  fileListView: 'tree',
  defaultSource: 'github-pr',
  lastRepoPath: '/Users/dev/podcast-go',
  findingsGrouping: 'severity',
  collapseViewedFiles: true,
  defaultAgent: 'codex',
  defaultModel: '',
  piDefaultModel: '',
  agyDefaultModel: '',
  defaultEffort: 'medium',
  defaultIntensity: 'standard',
  notifyOnComplete: true,
  codexPath: '',
  piPath: '',
  agyPath: '',
  ghPath: '',
};

/** 一条 finding discussion 预置对话,便于点开 f1 即见真实线程。 */
const SEED_MESSAGES: Record<string, Message[]> = {
  'd-f1': [
    {
      id: 'm-seed-1',
      discussionId: 'd-f1',
      role: 'user',
      text: '如果只想要个近似进度、不追求精确,能不能不加锁?',
      createdAt: now + 1000,
    },
    {
      id: 'm-seed-2',
      discussionId: 'd-f1',
      role: 'agent',
      text: [
        '近似进度也要跨线程,所以仍需原子类型。有两个修法:',
        '',
        '## 取舍',
        '',
        '### 推荐: `Ordering::Relaxed`',
        '',
        '它保证单变量原子性,开销接近裸加。要点:',
        '',
        '1. `fetch_add` 本身不可被打断,**不会丢更新**',
        '2. Relaxed 不约束跨变量的可见顺序',
        '3. 只读近似值时这层约束用不上',
        '',
        '```rust',
        'counter.fetch_add(1, Ordering::Relaxed);',
        '```',
        '',
        '### 最小止血方案',
        '',
        '- 把 `done` 换成 `AtomicUsize`',
        '- 读侧照旧,`load(Relaxed)` 即可',
      ].join('\n'),
      createdAt: now + 2000,
    },
  ],
  'd-user-seed': [
    {
      id: 'm-user-seed-1',
      discussionId: 'd-user-seed',
      role: 'user',
      text: '这里 done += 1 在并发下会不会丢更新?想听听 agent 的意见。',
      createdAt: now + 500,
    },
    {
      id: 'm-user-seed-2',
      discussionId: 'd-user-seed',
      role: 'agent',
      text: '会。读-改-写三步之间可被另一个 task 打断,统计值会偏小。这值得单独记一条。',
      createdAt: now + 1500,
    },
  ],
  'd-f5': [
    {
      id: 'm-seed-f5-q',
      discussionId: 'd-f5',
      role: 'user',
      text: '这个函数在本次改动里还有调用点吗?',
      createdAt: now + 3000,
    },
    {
      id: 'm-seed-f5',
      discussionId: 'd-f5',
      role: 'agent',
      text: '没有了 —— 最后一处引用随本次改动一并删除,这条 finding 描述的路径不可达。',
      createdAt: now + 3200,
    },
  ],
};

/**
 * 回写提案 fixture:三种状态各一,便于自查提案卡的 pending / applied / skipped 三态。
 * update 挂在 d-f1 的 agent 回复上;dismiss 走 d-f3(那条本就是剔除态,可自查恢复档)。
 */
const SEED_PROPOSALS: FindingProposal[] = [
  {
    id: 'p-update',
    reviewId: 'demo',
    discussionId: 'd-f1',
    messageId: 'm-seed-2',
    findingId: 'f1',
    kind: 'update',
    patch: {
      severity: 'medium',
      title: 'counter 跨 spawn 共享:近似进度下可放宽为 Relaxed 原子',
      body: '仍需原子类型(跨线程),但只求近似进度时 Ordering::Relaxed 即可,开销接近裸加。原文按「必须加锁」写,过重了。',
    },
    before: null,
    baseUpdatedAt: now,
    status: 'pending',
    createdAt: now + 2500,
    resolvedAt: null,
  },
  {
    id: 'p-dismiss',
    reviewId: 'demo',
    discussionId: 'd-f5',
    messageId: 'm-seed-f5',
    findingId: 'f5',
    kind: 'dismiss',
    patch: { reason: '这条路径的调用点已随本次改动删除,代码不可达;原文描述的场景在当前分支上不存在。' },
    before: null,
    baseUpdatedAt: now,
    status: 'pending',
    createdAt: now + 3500,
    resolvedAt: null,
  },
  {
    // 已提交的 finding:内容锁定,提案不可应用。同时 d-f7 没有消息,顺带自查「挂不上消息的提案」那条路
    id: 'p-locked',
    reviewId: 'demo',
    discussionId: 'd-f7',
    messageId: null,
    findingId: 'f7',
    kind: 'update',
    patch: { severity: 'medium', body: '重试耗尽后返回 null,建议改为抛出最后一次错误。' },
    before: null,
    baseUpdatedAt: now,
    status: 'pending',
    createdAt: now + 3800,
    resolvedAt: null,
  },
  {
    id: 'p-done',
    reviewId: 'demo',
    discussionId: 'd-user-seed',
    messageId: 'm-user-seed-2',
    findingId: null,
    kind: 'create',
    patch: {
      severity: 'high',
      category: 'Correctness',
      title: 'done += 1 在并发下丢更新',
      body: '多个 task 并发自增同一个非原子计数器,读-改-写之间可被打断,统计值会偏小。',
      file: 'src/pipeline.ts',
      line: 19,
      // 带 suggestion:它会随新 finding 落库并最终发给 author,卡上必须看得见
      suggestion: '      counter.fetch_add(1, Ordering::Relaxed);',
    },
    before: null,
    baseUpdatedAt: null,
    status: 'pending',
    createdAt: now + 4000,
    resolvedAt: null,
  },
];

// 三层审核规则 fixture:内置基线与合并逻辑直接复用 @shared/prompt(不再抄一份,免得与后端漂移),
// 这里只预置若干层覆盖,供三层编辑器双主题自查。
const promptLayers: Record<EditablePromptLayer, Partial<Record<PromptSectionKey, string>>> = {
  project: {
    // 只覆盖 Security / Architecture 两个类别 —— 用来自查审核重点在「逐类别混合来源」下的显示
    focus:
      '- Security: 额外盯 Electron IPC 边界的输入校验;直接拼接的 SQL / shell 警惕注入\n- Architecture: codex thread 只读沙箱假设不得被打破;主 / 渲染进程职责不越界',
    ignore: '额外忽略:`preview.html` 与 `src/renderer/preview/`(前端自查用的 fixture,不进 app 打包路径)。',
    context: '本仓库:Electron + Node/TS 主进程后端 + codex app-server;前端为 React SPA;审核 agent 只读代码,不改动。',
    // 只覆盖 high 一档 —— 用来自查右栏「逐档 provenance」在混合来源下的显示
    severity: '- high: 仅安全问题与数据损坏;性能退化不算 high',
  },
  global: {
    tone: '追问回复保持简洁,不复述已在 diff 中的代码;\n先给结论,再给依据。',
  },
};

function buildPromptView(cwd?: string): ReviewPromptView {
  // 无 cwd 时后端读不到 project 层文件,合并里就不该有 project 覆盖
  const { sections } = mergeLayers(cwd ? promptLayers.project : {}, promptLayers.global);
  return {
    sections,
    // 与后端同样按 cwd 门控:demo review 带 repoPath,规则屏继承它;`?source=github` 则落到未选态
    projectPath: cwd ? `${cwd}/.duetlens/review.md` : null,
    // 后端返回绝对路径,`~` 折叠是渲染层的事;fixture 跟着给绝对路径才测得到折叠
    globalPath: '/Users/dev/.duetlens/review.md',
  };
}

/**
 * 与 ReviewStore.updateFinding 同一口径的改写:本轮判定仍存在的条目一旦被改写正文,
 * 旧复核说明与没跟着刷新的旧补丁一并作废,正文轮次推到本轮。
 *
 * 就地编辑与采纳提案都得走它 —— 提案那条若图省事直接 `{...f, ...patch}`,预览会留着旧说明与
 * 旧补丁,给出与实机**相反**的结果,而预览正是人工验收看的那一屏。
 */
function editFinding(f: Finding, patch: ProposalUpdatePatch, currentRound: number): Finding {
  const body = patch.body ?? f.body;
  const rewritten = body.trim() !== '' && body !== f.body;
  const supersedes = rewritten && isStillPresent(f, currentRound);
  return {
    ...f,
    severity: patch.severity ?? f.severity,
    category: patch.category === undefined ? f.category : patch.category,
    title: patch.title ?? f.title,
    body,
    suggestion:
      patch.suggestion === undefined ? (supersedes ? null : f.suggestion) : patch.suggestion,
    resolutionNote: supersedes ? null : f.resolutionNote,
    bodyRound: rewritten ? currentRound : f.bodyRound,
    updatedAt: Date.now(),
  };
}

/** 与 review-manager 的 snapshotPatched 同口径:按前后差异拍,连带作废的那几项也要能撤回来。 */
function snapshotChanged(before: Finding, after: Finding): ProposalUpdateBefore {
  const keys = ['severity', 'category', 'title', 'body', 'suggestion', 'resolutionNote', 'bodyRound'] as const;
  const snapshot: Record<string, unknown> = {};
  for (const k of keys) if (after[k] !== before[k]) snapshot[k] = before[k];
  return snapshot as ProposalUpdateBefore;
}

/** 装一个 stub 到 window.duetlens;写路径(triage/编辑/讨论)真的改内存态并经事件回推,便于自查闭环。 */
export function installPreviewApi(): void {
  const diff = parseUnifiedDiff(RAW_DIFF);
  // ?source=github 切到 github-pr 以自查提交屏;?submit=invalid|failed 强制模拟提交结果
  const params = new URLSearchParams(window.location.search);
  const entryState = params.get('entry-state');
  const mainCheckout = UI_SETTINGS.lastRepoPath;
  const linkedBranch = 'virtual-streaming';
  const linkedCheckout = `/Users/dev/.gitbutler/worktrees/podcast-go/${linkedBranch}`;
  const linkedBase = 'd52e4d8c141dd73115d71cadde197b4f52c9e830';
  const withWorktrees = entryState === 'gb-worktrees' || entryState === 'gb-linked';
  // 刷新后模拟 worktree 移除、列表恢复、模式降级或栈底变化。
  const worktreeRefresh = params.get('worktree-refresh');
  const inspectionCounts = new Map<string, number>();
  const asGithub = (params.get('source') ?? '').startsWith('github');
  const forceSubmit = params.get('submit');
  // ?scan 让 demo review 处于首轮机审态,用于自查扫描 timeline
  const asScanning = params.has('scan');
  // ?clean 零 finding:自查扫描结束「干净通过」的正向空态
  const asClean = params.has('clean');
  // ?stream findings 逐条经事件流到达(复现流式插入内联卡时的重绘行为)
  const asStream = params.has('stream');
  // ?round=failed 让当前轮停在失败态,自查进度条的失败卡与状态栏指路
  const asRoundFailed = params.get('round') === 'failed';
  // ?scan&round=retrying 模拟 agent 自行退避重试(那几十秒原本没有任何信号)
  const asRetrying = params.get('round') === 'retrying';
  let retrySimulated = false;
  let activitySimulated = false;
  let usageSimulated = false;
  // 可变:重跑 stub 会改 currentRound / status,模拟后端回推后的新值
  // ?scope= 落在某个提交范围上:轮次 0 = 未机审,scanning / done 各推进一档。
  // 屏上认的是这几个字段(见 domain.isUnscanned),故这里只调它们
  const scopeOverride: Partial<Review> =
    SCOPE_MODE === 'scanning'
      ? { currentRound: 1, status: 'scanning' as const, summaryRound: null }
      : SCOPE_MODE === 'done'
        ? { currentRound: 1, status: 'reviewing' as const, summaryRound: 1 }
        : SCOPE_MODE
          ? { currentRound: 0, status: 'reviewing' as const, summaryRound: null, summaryBody: null }
          : {};
  let review: Review = {
    ...REVIEW,
    ...(asGithub
      ? { source: 'github-pr' as const, sourceRef: 'xieziyu/podcast-go#482', repoPath: null, title: '#482 · feat: streaming transcode pipeline' }
      : {}),
    ...(asScanning ? { status: 'scanning' as const } : {}),
    ...(asRoundFailed ? { status: 'failed' as const } : {}),
    ...scopeOverride,
  };
  /** 未机审那两档:findings / 轮次都还不存在 */
  const scopeIdle = SCOPE_MODE != null && SCOPE_MODE !== 'scanning' && SCOPE_MODE !== 'done';
  // entry-state=pick 清掉记住的仓库,自查本地仓库档的选目录空态
  // ?mode= / ?theme= 直接开在某套配色上:出图与逐屏比色都要它,靠点 rail 那颗钮只能切明暗、切不了主题。
  // SettingsProvider 拿同一个查询串播首帧种子,这里再喂给「持久化值」,免得种子被这份 stub 覆盖回来。
  let uiSettings: UiSettings = {
    ...UI_SETTINGS,
    ...(entryState === 'pick' ? { lastRepoPath: '' } : {}),
    ...(entryState === 'gb-linked' ? { lastRepoPath: linkedCheckout } : {}),
    ...readThemeQuery(),
  };
  // 预置一个已看文件,证明启动即从后端恢复 per-review 进度(非组件默认空态)
  // ?tab=findings|discussion|summary 强制初始右栏 tab(自查用,如在扫描期停在 Discussion 看进度头)
  const forcedTab = params.get('tab');
  let reviewUiState: ReviewUiState = {
    viewedFiles: diff.length > 1 ? [diff[1].path] : diff.slice(0, 1).map((f) => f.path),
    lastActiveTab:
      forcedTab === 'findings' || forcedTab === 'discussion' || forcedTab === 'summary'
        ? forcedTab
        : null,
  };
  const findings =
    asClean || asStream || scopeIdle
      ? []
      : SCOPE_MODE === 'scanning'
        ? []
        : SCOPE_MODE === 'done'
          ? FINDINGS.slice(0, 3).map((f) => ({ ...f, round: 1, lastSeenRound: 1 }))
          : FINDINGS.map((f) => ({ ...f }));
  const rounds: ReviewRound[] =
    scopeIdle
      ? []
      : SCOPE_MODE
        ? [
            {
              ...ROUNDS[0],
              round: 1,
              status: SCOPE_MODE === 'scanning' ? ('scanning' as const) : ('done' as const),
              startedAt: Date.now() - 48_000,
              endedAt: SCOPE_MODE === 'scanning' ? null : Date.now() - 6_000,
            },
          ]
        : asClean || asStream
      // 零 finding + 扫描中 = 首条结论出来之前那几分钟(最难熬的一段),仍然要有在跑的轮次
      ? asScanning ? [{ ...ROUNDS[1] }] : []
      : asRoundFailed
        ? [{ ...ROUNDS[0] }, { ...FAILED_ROUND }]
        : ROUNDS.map((r) => ({ ...r }));
  // ?scan:把当前轮改成真的在跑 —— 动作流的时标相对 startedAt 算,
  // 沿用 fixture 里 25 分钟前那个开始时刻会让每条动作都显示成 25:00+
  if (asScanning && rounds.length) {
    rounds[rounds.length - 1] = {
      ...rounds[rounds.length - 1],
      status: 'scanning',
      startedAt: Date.now() - 48_000,
      endedAt: null,
    };
  }
  const discussions = asClean || asStream ? [] : DISCUSSIONS.map((d) => ({ ...d }));
  const msgStore: Record<string, Message[]> = structuredClone(SEED_MESSAGES);
  const proposals: FindingProposal[] =
    asClean || asStream ? [] : structuredClone(SEED_PROPOSALS);
  // ?scope= 一律落在被钉住的那个 commit 上;不给就停在整个 PR
  let activeScope: string | null = SCOPE_MODE ? PINNED_SHA : null;
  /**
   * 屏上那条**子行**:身份是被钉住的那个 commit(baseRef 为空 —— 钉在 commit 上时基线只能是
   * 它的父提交,顶栏那枚 ← base chip 因此不该出),轮次 / findings 仍取可变的 demo 那份,
   * 好让 ?scope= 的几档落在同一条上。
   */
  const scopeChild = (sha: string): Review => ({
    ...review,
    id: SCOPE_CHILD_ID,
    parentReviewId: 'demo',
    headRef: sha,
    baseRef: null,
    title: `#482 @${sha.slice(0, 7)} · ${
      SCOPE_COMMITS.find((c) => c.oid === sha)?.headline ??
      PR_COMMITS.find((c) => c.oid === sha)?.headline ??
      'fix: guard nil encoder on cutover'
    }`,
  });
  /** 正在流式回复的讨论 → turnId;叫停与「已被停掉」的判定都看它 */
  const liveReplies = new Map<string, string>();
  const listeners = new Set<(e: ReviewEvent) => void>();
  const startListeners = new Set<(p: ReviewStartProgress) => void>();
  // 屏落在某个提交范围上时收件人是那条子行(总线按 reviewId 分发);仍写死容器 id 的话,
  // 开跑 / 重跑 / 叫停在预览里全是「点了没反应」
  const fire = (e: ReviewEvent) => {
    const ev: ReviewEvent =
      activeScope && e.reviewId === 'demo' ? { ...e, reviewId: SCOPE_CHILD_ID } : e;
    for (const l of listeners) l(ev);
  };
  /** 按给定时刻推进启动阶段(首发浮层与重跑面板的慢启动自查共用) */
  const stageAt = (startId: string | undefined, stage: ReviewStartStage, ms: number) =>
    window.setTimeout(() => {
      for (const l of startListeners) l({ startId: startId ?? '', stage });
    }, ms);
  // 通知在真实里由 main 派发;preview 用测试钩子(window.__fireInApp)触发应用内提示自查。
  const openReviewListeners = new Set<(p: { reviewId: string }) => void>();
  const inAppListeners = new Set<(n: CompletionNotice) => void>();
  (window as unknown as { __fireInApp?: (n: CompletionNotice) => void }).__fireInApp = (n) => {
    for (const l of inAppListeners) l(n);
  };
  // 点系统通知那条路。它的订阅是**挂载时装一次**的,故只有从这里发才验得到闭包取的是不是最新状态
  (
    window as unknown as { __fireOpenReview?: (p: { reviewId: string; discussionId?: string }) => void }
  ).__fireOpenReview = (p) => {
    for (const l of openReviewListeners) l(p);
  };

  const updateListeners = new Set<(s: UpdateStatus) => void>();
  const fireUpdate = (): void => {
    for (const l of updateListeners) l(updateStatus);
  };
  let updateStatus: UpdateStatus = UPDATE_FIXTURES[params.get('upd') ?? 'current'] ?? {
    phase: 'current',
  };
  const emit = (payload: Finding) => {
    const i = findings.findIndex((f) => f.id === payload.id);
    if (i >= 0) findings[i] = payload;
    fire({ reviewId: 'demo', type: 'finding', payload });
  };

  // ?stream:挂载后逐条把 finding + 承载 discussion 经事件流推入(模拟机审流式上报)
  if (asStream) {
    FINDINGS.forEach((f, idx) => {
      setTimeout(() => {
        const disc = DISCUSSIONS.find((d) => d.id === f.discussionId);
        if (disc) {
          discussions.push(disc);
          fire({ reviewId: 'demo', type: 'discussion', payload: disc });
        }
        findings.push({ ...f });
        fire({ reviewId: 'demo', type: 'finding', payload: { ...f } });
      }, 700 + idx * 650);
    });
  }

  const api: DuetlensApi = {
    getAppInfo: async () => ({
      name: 'Duetlens (preview)',
      version: APP_VERSION,
      electron: '34.0.0',
      chrome: '132.0',
      node: '20.18',
      platform: 'darwin',
    }),
    // onboarding 自查:?ob=ready|no-codex|no-agent|pi-no-cred|gh-out(缺省 ready);略延时以看 checking 态
    checkEnvironment: async () => {
      await new Promise((r) => setTimeout(r, 500));
      const ob = params.get('ob') ?? 'ready';
      const codexOk = { codex: { status: 'ok', version: '0.144.5' }, appServer: { status: 'ok', error: null } } as const;
      const codexMissing = { codex: { status: 'missing', version: null }, appServer: { status: 'skipped', error: null } } as const;
      const piOk = {
        status: 'ok', version: '0.87.0', ready: 'ok', models: 64, defaultModel: 'anthropic/claude-opus-5', error: null,
      } as const;
      const piMissing = { status: 'missing', version: null, ready: 'skipped', models: 0, defaultModel: null, error: null } as const;
      const piNoCred = { ...piOk, ready: 'fail', models: 0, defaultModel: null, error: '没有配好凭证的 provider' } as const;
      const ghOk = { status: 'ok', user: 'xieziyu' } as const;
      if (ob === 'no-codex') return { ...codexMissing, pi: piOk, gh: ghOk };
      if (ob === 'no-agent') return { ...codexMissing, pi: piMissing, gh: ghOk };
      if (ob === 'pi-no-cred') return { ...codexOk, pi: piNoCred, gh: ghOk };
      if (ob === 'gh-out') return { ...codexOk, pi: piOk, gh: { status: 'missing', user: null } };
      return { ...codexOk, pi: piOk, gh: ghOk };
    },
    review: {
      list: async () => [review],
      listRecent: async () => (params.has('empty') ? [] : RECENT_REVIEWS),
      // ?review=error 模拟读库失败,自查依赖它的屏不会卡在加载态
      get: async (id) => {
        if (params.get('review') === 'error') throw new Error('database is locked');
        // 写路径(重跑 / 状态流转)只作用于可变的 demo 那条;其余 id 是多 tab 自查的静态陪衬。
        // 认不出的 id 一律 null,与真实后端一致 —— 回落到 demo 的话,`?restore=` 里那些
        // 已删 / 已过期的 id 会被喂成一条真 review,恢复时该被剔除的那一支就永远验不到。
        if (id === 'demo') return review;
        if (id === SCOPE_CHILD_ID) return scopeChild(activeScope ?? SCOPE_CHILD_SHA);
        return recentReviewOf(id);
      },
      findings: async () => findings,
      diff: async () => diff,
      // ?submit=invalid 时最新 diff 已推进(锚点落空),?latest=error 模拟 gh 读不到
      latestDiff: async () => {
        await new Promise((r) => setTimeout(r, 600));
        if (params.get('latest') === 'error')
          return { ok: false, message: 'gh: Could not resolve to a PullRequest with the number of 482.' };
        // ?latest=narrow 模拟宽 base:PR 自己的 diff 比审核时那份窄,锚在别的 PR 文件上的条目落到范围外
        if (params.get('latest') === 'narrow')
          return {
            ok: true,
            diff: diff.filter((f) => f.path !== 'src/worker.rs'),
            headSha: 'bb17e4f0a993',
            headMoved: false,
          };
        const moved = forceSubmit === 'invalid';
        return {
          ok: true,
          diff: moved ? parseUnifiedDiff(RAW_DIFF_MOVED) : diff,
          headSha: moved ? 'c7d19ab4e102' : 'bb17e4f0a993',
          headMoved: moved,
        };
      },
      fileContent: async (_r, path) => (path === 'src/pipeline.ts' ? PIPELINE_SRC : null),
      discussions: async () => discussions,
      proposals: async () => proposals,
      messages: async (discussionId) => msgStore[discussionId] ?? [],
      // ?start 模拟大 PR 的慢启动(阶段按真实顺序推进,diff 停够久能看到「拉取偏慢」提示);
      // ?start=error 在 diff 阶段失败,自查浮层的错误态
      start: async (input) => {
        if (input.source === 'gitbutler-vbranch' && input.ref === linkedBranch && input.repoPath !== mainCheckout) {
          throw new Error('虚拟分支必须从主工作区审核');
        }
        const mode = params.get('start');
        if (mode === null) return review;
        const at = (stage: ReviewStartStage, ms: number) => stageAt(input.startId, stage, ms);
        at('resolve', 120);
        at('diff', 1_100);
        if (mode === 'error') {
          await new Promise((r) => window.setTimeout(r, 4_000));
          throw new Error(
            'gh pr diff 失败:GraphQL: Could not resolve to a PullRequest with the number of 482. (repository.pullRequest)',
          );
        }
        at('record', 12_000);
        at('agent', 13_000);
        await new Promise((r) => window.setTimeout(r, 14_000));
        return review;
      },
      rounds: async (id) => {
        const other = recentReviewOf(id);
        return other ? roundsOf(other) : rounds;
      },
      // 开一轮:插入 scanning 记录并回推,4s 后收轮 —— 够看清面板→扫描→收轮的整条视觉链路。
      // ?rerun=slow 模拟大 PR 的慢启动(阶段按真实顺序推进,record 停够久能看到「读 PR 评论」提示)
      rerun: async (_r, input) => {
        const slow = params.get('rerun') === 'slow';
        if (slow) {
          const at = (stage: ReviewStartStage, ms: number) => stageAt(input?.startId, stage, ms);
          at('diff', 900);
          // record 停够久,自查得到「读 PR 评论」那条慢提示(6s 才现)
          at('record', 3_600);
          at('agent', 15_000);
        }
        if (params.get('retry') === 'error') {
          if (slow) await new Promise((r) => window.setTimeout(r, 4_000));
          throw new Error(
            "Error invoking remote method 'review:rerun': Error: Command failed: but diff feat/entry-branch-picker --no-tui --json\nNo ID found for entity No ID found for entity\n",
          );
        }
        if (slow) await new Promise((r) => window.setTimeout(r, 16_000));
        const round: ReviewRound = {
          reviewId: 'demo',
          round: rounds.length + 1,
          agentSessionId: `thread-demo-${rounds.length + 1}`,
          headSha: 'bb17e4f0a993',
          status: 'scanning',
          note: input?.note ?? null,
          newFindings: 0,
          fixedCount: 0,
          suppressedCount: 0,
          errorMessage: null,
          errorKind: null,
          changedFiles: [],
          codeChanged: true,
          startedAt: Date.now(),
          endedAt: null,
        };
        rounds.push(round);
        review = { ...review, currentRound: round.round, status: 'scanning' };
        fire({ reviewId: 'demo', type: 'round', payload: round });
        fire({ reviewId: 'demo', type: 'status', payload: 'scanning' });
        setTimeout(() => {
          const done: ReviewRound = { ...round, status: 'done', newFindings: 1, fixedCount: 1, endedAt: Date.now() };
          rounds[rounds.length - 1] = done;
          const settled = scanDoneStatus(review.source);
          review = { ...review, status: settled };
          fire({ reviewId: 'demo', type: 'round', payload: done });
          fire({ reviewId: 'demo', type: 'status', payload: settled });
        }, 4000);
        return round;
      },
      // 重试:沿用同一轮号覆盖失败记录,3s 后收轮 —— 与后端 startRound 的 upsert 语义一致
      retryRound: async () => {
        // ?retry=error:重跑/重试在**开跑前**就失败(source 没了),自查 LaunchError 的呈现
        if (params.get('retry') === 'error')
          throw new Error(
            "Error invoking remote method 'review:retry-round': Error: Command failed: but diff feat/entry-branch-picker --no-tui --json\nNo ID found for entity No ID found for entity\n",
          );
        const failed = rounds[rounds.length - 1];
        const round: ReviewRound = {
          ...failed,
          status: 'scanning',
          errorMessage: null,
          errorKind: null,
          startedAt: Date.now(),
          endedAt: null,
        };
        rounds[rounds.length - 1] = round;
        review = { ...review, status: 'scanning' };
        fire({ reviewId: 'demo', type: 'round', payload: round });
        fire({ reviewId: 'demo', type: 'status', payload: 'scanning' });
        setTimeout(() => {
          const done: ReviewRound = { ...round, status: 'done', newFindings: 1, endedAt: Date.now() };
          rounds[rounds.length - 1] = done;
          const settled = scanDoneStatus(review.source);
          review = { ...review, status: settled };
          fire({ reviewId: 'demo', type: 'round', payload: done });
          fire({ reviewId: 'demo', type: 'status', payload: settled });
        }, 3000);
        return round;
      },
      // 叫停:本轮就地收成 stopped,已上报的 findings 一条不动 —— 与后端 settleRound 同语义
      stopScan: async () => {
        if (params.get('stop') === 'error')
          throw new Error(
            "Error invoking remote method 'review:stop-scan': Error: 本轮机审已结束,无需停止",
          );
        const cur = rounds[rounds.length - 1];
        const stopped: ReviewRound = { ...cur, status: 'stopped', endedAt: Date.now() };
        rounds[rounds.length - 1] = stopped;
        const settled = scanDoneStatus(review.source);
        review = { ...review, status: settled };
        fire({ reviewId: 'demo', type: 'round', payload: stopped });
        fire({ reviewId: 'demo', type: 'status', payload: settled });
      },
      // ---- 审核范围(整个 PR ⇄ PR 里的某个提交)----
      //
      // 子行与容器在预览里共用同一份 demo 数据:要验的是屏上那几个分支,它们只读
      // currentRound / status / findings。真后端会给一条 id 不同的子 review。
      listScopes: async (parentId) => {
        await new Promise((r) => setTimeout(r, 220));
        if (params.get('scopes') === 'error') throw new Error('gh: Not Found (HTTP 404)');
        return {
          pr: {
            reviewId: parentId,
            status: 'reviewing' as const,
            currentRound: 2,
            findingCount: 7,
            submittableCount: 5,
            submittedCount: 0,
          },
          commits: SCOPE_COMMITS.map((c) => {
            // 当前停着的那个 commit 的状态跟着 ?scope= 走,其余按 fixture 里写死的
            const here = SCOPE_MODE != null && c.oid === PINNED_SHA;
            const round = here ? review.currentRound : c.round;
            const nf = here ? findings.length : c.findings;
            return {
              commit: {
                oid: c.oid,
                headline: c.headline,
                author: c.author,
                committedDate: new Date(now - c.hoursAgo * 3600_000).toISOString(),
                isMerge: false,
              },
              reviewId: round > 0 || here ? `scope-${c.oid.slice(0, 7)}` : null,
              status: here ? review.status : round > 0 ? ('reviewing' as const) : null,
              currentRound: round > 0 || here ? round : null,
              findingCount: nf,
              submittableCount: here ? nf : Math.max(0, nf - c.submitted),
              submittedCount: here ? 0 : c.submitted,
            };
          }),
          capped: false,
        };
      },
      // 切范围只拉 diff、不起 agent。?scope=fetching 让它一直不返回,好把在途占位拍下来。
      // 返回的必须是**子行**:回容器那条的话,commit 范围下仍会画出 PR 的标题与 base chip。
      openScope: async (_p, sha) => {
        await new Promise((r) => setTimeout(r, SCOPE_MODE === 'fetching' ? 600_000 : 260));
        if (params.get('scopes') === 'open-error')
          throw new Error('commit 9f3c1ad 不在 #482 里(可能已被 force-push 挤掉);请重新选择审核范围');
        activeScope = sha;
        return scopeChild(sha);
      },
      startScan: async (_r, input) => {
        const at = (stage: ReviewStartStage, ms: number) => stageAt(input?.startId, stage, ms);
        at('diff', 700);
        at('record', 1_800);
        at('agent', 2_600);
        await new Promise((r) => window.setTimeout(r, 3_200));
        if (params.get('scopes') === 'scan-error')
          throw new Error(
            "Error invoking remote method 'review:start-scan': Error: Command failed: gh pr diff 482\ngh: Not Found (HTTP 404)\n",
          );
        const round: ReviewRound = {
          ...ROUNDS[0],
          reviewId: 'demo',
          round: 1,
          status: 'scanning',
          note: input?.note ?? null,
          newFindings: 0,
          fixedCount: 0,
          startedAt: Date.now(),
          endedAt: null,
        };
        rounds.push(round);
        review = { ...review, currentRound: 1, status: 'scanning' };
        fire({ reviewId: 'demo', type: 'round', payload: round });
        fire({ reviewId: 'demo', type: 'status', payload: 'scanning' });
        return round;
      },
      scopePending: async () => (SCOPE_MODE ? 4 : 0),
      resume: async () => review,
      // ?busy=N 模拟 N 条会话正在跑;=4 即满载,入口据此显示拦截面板
      capacity: async () => {
        const busyCount = Math.min(4, Number(params.get('busy') ?? 0) || 0);
        return {
          max: 4,
          live: Math.max(busyCount, busyCount ? 4 : 0),
          busy: BUSY_REVIEWS.slice(0, busyCount),
        };
      },
      release: async () => {},
      delete: async () => {},
      addDiscussion: async (_r, anchor) => {
        const d: Discussion = {
          id: `d-user-${Date.now()}`,
          reviewId: 'demo',
          kind: 'user',
          origin: 'manual',
          file: anchor?.file ?? null,
          line: anchor?.line ?? null,
          lineEnd: anchor?.lineEnd ?? null,
          createdAt: Date.now(),
        };
        discussions.push(d);
        fire({ reviewId: 'demo', type: 'discussion', payload: d });
        return d;
      },
      /**
       * 走完整条在途气泡的四个阶段:排队 → 起跑取证 → 逐段出字 → 落定。
       * `?reply=fail|stop` 分别自查中断态(残文定格)与「停止」按钮。
       */
      sendMessage: async (_r, discussionId, text) => {
        const userMsg: Message = {
          id: `m-${Date.now()}-u`,
          discussionId,
          role: 'user',
          text,
          createdAt: Date.now(),
        };
        (msgStore[discussionId] ??= []).push(userMsg);
        fire({ reviewId: 'demo', type: 'message', payload: userMsg });

        const mode = params.get('reply') ?? '';
        const turnId = `t-${Date.now()}`;
        const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
        // 排队:真实里这一段可能长达整轮扫描,预览给够看清那一格的时间
        await wait(mode === 'queue' ? 6_000 : 1_200);
        fire({ reviewId: 'demo', type: 'reply-started', discussionId });
        liveReplies.set(discussionId, turnId);

        // 取证:两条动作走 started → completed,与真实事件形状一致
        const act = (ev: AgentEvent) => fire({ reviewId: 'demo', type: 'agent', payload: ev });
        act({ kind: 'command', command: 'cat src/pipeline.ts', status: 'inProgress', actions: [{ type: 'read', path: 'src/pipeline.ts' }] });
        await wait(1_100);
        act({ kind: 'command', command: 'cat src/pipeline.ts', status: 'completed', actions: [{ type: 'read', path: 'src/pipeline.ts' }], durationMs: 1_050 });
        act({ kind: 'command', command: 'rg "counter" src', status: 'inProgress', actions: [{ type: 'search', query: 'counter', path: 'src' }] });
        await wait(900);
        act({ kind: 'command', command: 'rg "counter" src', status: 'completed', actions: [{ type: 'search', query: 'counter', path: 'src' }], durationMs: 880 });
        if (!liveReplies.has(discussionId)) return userMsg;

        // 工具调用先于回复文本:提案卡应挂在**产生它的**这条在途回复下。
        // `?reply=orphan` 让这一问提完提案就空手收尾 —— 它此后永远挂不上消息,
        // 下一问不许把它认领过去(见 useReviewStream 的 proposalIds)。
        let livePropId: string | null = null;
        if (mode === 'propose' || mode === 'orphan') {
          const p: FindingProposal = {
            id: `p-live-${turnId}`,
            reviewId: 'demo',
            discussionId,
            messageId: null,
            findingId: findings[0]?.id ?? null,
            kind: 'update',
            patch: { severity: 'low', title: `这一问提的改法(${turnId})` },
            before: null,
            baseUpdatedAt: findings[0]?.updatedAt ?? Date.now(),
            status: 'pending',
            createdAt: Date.now(),
            resolvedAt: null,
          } as FindingProposal;
          proposals.push(p);
          livePropId = p.id;
          fire({ reviewId: 'demo', type: 'finding-proposal', payload: p });
          if (mode === 'orphan') {
            await wait(700);
            liveReplies.delete(discussionId);
            fire({ reviewId: 'demo', type: 'reply-ended', discussionId, turnId, outcome: 'stopped' });
            return userMsg; // 空手收尾:提案留下,回复没有
          }
        }

        // 出字:按真实观测的粒度(一次几个字)推,好看清吸底与 markdown 抖动
        const full = REPLY_TEXT;
        let sent = 0;
        while (sent < full.length) {
          await wait(55);
          if (liveReplies.get(discussionId) !== turnId) return userMsg; // 被停了
          const step = Math.min(4 + Math.floor(sent / 40), 12);
          const chunk = full.slice(sent, sent + step);
          sent += chunk.length;
          fire({ reviewId: 'demo', type: 'reply-delta', discussionId, turnId, text: chunk });
          if (mode === 'fail' && sent > full.length / 3) {
            liveReplies.delete(discussionId);
            fire({ reviewId: 'demo', type: 'reply-ended', discussionId, turnId, outcome: 'failed' });
            throw new Error(
              `Error invoking remote method 'review:send-message': Error: ${FOLLOWUP_REPLY_FAILED_CODE} 追问失败: stream disconnected before completion`,
            );
          }
        }
        liveReplies.delete(discussionId);
        const agentMsg: Message = {
          id: `m-${Date.now()}-a`,
          discussionId,
          role: 'agent',
          text: full,
          createdAt: Date.now(),
        };
        msgStore[discussionId].push(agentMsg);
        fire({ reviewId: 'demo', type: 'message', payload: agentMsg });
        // 与 ReviewSession.bindProposals 同语义:turn 收尾后才知道该挂哪条消息
        if (livePropId) {
          const i = proposals.findIndex((x) => x.id === livePropId);
          proposals[i] = { ...proposals[i], messageId: agentMsg.id };
          fire({ reviewId: 'demo', type: 'finding-proposal', payload: proposals[i] });
        }
        fire({ reviewId: 'demo', type: 'reply-ended', discussionId, turnId, outcome: 'ok' });
        return agentMsg;
      },
      // 叫停这一问:与后端同语义 —— 残文留在屏上、不落库,轮次与 review 状态一个字不动
      stopReply: async (_r, discussionId) => {
        const turnId = liveReplies.get(discussionId);
        if (!turnId) throw new Error(
          "Error invoking remote method 'review:stop-reply': Error: 这一问没有在跑的轮次,停不下来",
        );
        liveReplies.delete(discussionId);
        fire({ reviewId: 'demo', type: 'reply-ended', discussionId, turnId, outcome: 'stopped' });
      },
      clearDiscussion: async (_r, discussionId) => {
        msgStore[discussionId] = [];
        fire({ reviewId: 'demo', type: 'messages-cleared', discussionId });
      },
      // 提案三个去向:与后端同样真的改内存态并回推,便于在预览里走完「应用 → 卡片刷新 → 撤销」
      applyProposal: async (_r, proposalId) => {
        const i = proposals.findIndex((p) => p.id === proposalId);
        const p = proposals[i];
        const f = p.findingId ? findings.find((x) => x.id === p.findingId) : null;
        // 旧值快照与后端同步落下 —— 不记的话预览里永远走不到「↩ 撤销」那条路
        let before: FindingProposal['before'] = null;
        if (p.kind === 'update' && f) {
          // 与后端同口径:走同一套改写规则,快照按前后差异拍(拍全量会让撤销顺手回滚应用之后的编辑)
          const next = editFinding(f, p.patch as ProposalUpdatePatch, review.currentRound);
          before = snapshotChanged(f, next);
          emit(next);
        } else if ((p.kind === 'dismiss' || p.kind === 'restore') && f) {
          before = { triage: f.triage, dismissReason: f.dismissReason, autoClosed: f.autoClosed };
          emit({
            ...f,
            triage: p.kind === 'dismiss' ? 'dismiss' : 'open',
            dismissReason: p.kind === 'dismiss' ? p.patch.reason : null,
            autoClosed: false,
            updatedAt: Date.now(),
          });
        }
        const next = { ...p, before, status: 'applied' as const, resolvedAt: Date.now() } as FindingProposal;
        proposals[i] = next;
        fire({ reviewId: 'demo', type: 'finding-proposal', payload: next });
        return next;
      },
      skipProposal: async (_r, proposalId) => {
        const i = proposals.findIndex((p) => p.id === proposalId);
        const next = { ...proposals[i], status: 'skipped' as const, resolvedAt: Date.now() };
        proposals[i] = next;
        fire({ reviewId: 'demo', type: 'finding-proposal', payload: next });
        return next;
      },
      undoProposal: async (_r, proposalId) => {
        const i = proposals.findIndex((p) => p.id === proposalId);
        const p = proposals[i];
        const f = p.findingId ? findings.find((x) => x.id === p.findingId) : null;
        // 逐字写回快照,不过 editFinding —— 回滚不是一次新表态(同后端 ReviewStore.restoreFinding)
        if (f && p.before) emit({ ...f, ...p.before, updatedAt: Date.now() });
        const next = { ...p, status: 'skipped' as const, resolvedAt: Date.now() };
        proposals[i] = next;
        fire({ reviewId: 'demo', type: 'finding-proposal', payload: next });
        return next;
      },
      setTriage: async (_r, findingId, triage, reason) => {
        const f = findings.find((x) => x.id === findingId)!;
        const next = {
          ...f,
          triage,
          dismissReason: triage === 'dismiss' ? (reason?.trim() || null) : null,
          updatedAt: Date.now(),
        };
        emit(next);
        return next;
      },
      setFindingAnchor: async (_r, findingId, line) => {
        const f = findings.find((x) => x.id === findingId)!;
        // 与后端同一口径:line=0 只置降级位,原行号留着(摘要要写出 file:line,也才能改回行评论)
        const next =
          line > 0
            ? { ...f, line, anchorDropped: false, updatedAt: Date.now() }
            : { ...f, anchorDropped: true, updatedAt: Date.now() };
        emit(next);
        return next;
      },
      // 手动新增 finding(origin=manual):建 finding + 承载 discussion,回推两事件
      addFinding: async (_r, input) => {
        const ts = Date.now();
        const id = `f-manual-${ts}`;
        const discussionId = `d-${id}`;
        const finding: Finding = {
          id,
          reviewId: 'demo',
          discussionId,
          origin: 'manual',
          severity: input.severity,
          category: input.category ?? null,
          title: input.title,
          body: input.body ?? '',
          file: input.file,
          line: input.line,
          suggestion: input.suggestion ?? null,
          anchorDropped: false,
          triage: 'open',
          dismissReason: null,
          submission: 'unsubmitted',
          submittedUrl: null,
          submittedRound: null,
          round: 2,
          bodyRound: 2,
          lastSeenRound: 2,
          resolution: null,
          resolutionNote: null,
          autoClosed: false,
          originTurn: null,
          verdict: null,
          verdictNote: null,
          verdictTurn: null,
          verdictRound: null,
          createdAt: ts,
          updatedAt: ts,
        };
        const discussion: Discussion = {
          id: discussionId,
          reviewId: 'demo',
          kind: 'finding',
          origin: 'manual',
          file: input.file,
          line: input.line,
          lineEnd: null,
          createdAt: ts,
        };
        findings.push(finding);
        discussions.push(discussion);
        fire({ reviewId: 'demo', type: 'finding', payload: finding });
        fire({ reviewId: 'demo', type: 'discussion', payload: discussion });
        return finding;
      },
      promoteDiscussion: async (_r, discussionId) => {
        const d = discussions.find((x) => x.id === discussionId)!;
        const firstUser = (msgStore[discussionId] ?? []).find((m) => m.role === 'user');
        const ts = Date.now();
        const finding: Finding = {
          id: `f-promoted-${ts}`,
          reviewId: 'demo',
          discussionId,
          origin: 'promoted',
          severity: 'medium',
          category: null,
          title: firstUser ? firstUser.text.slice(0, 60) : '待补充标题',
          body: firstUser?.text ?? '',
          file: d.file!,
          line: d.line!,
          suggestion: null,
          anchorDropped: false,
          triage: 'open',
          dismissReason: null,
          submission: 'unsubmitted',
          submittedUrl: null,
          submittedRound: null,
          round: 2,
          bodyRound: 2,
          lastSeenRound: 2,
          resolution: null,
          resolutionNote: null,
          autoClosed: false,
          originTurn: null,
          verdict: null,
          verdictNote: null,
          verdictTurn: null,
          verdictRound: null,
          createdAt: ts,
          updatedAt: ts,
        };
        const di = discussions.findIndex((x) => x.id === discussionId);
        discussions[di] = { ...d, kind: 'finding', origin: 'promoted' };
        findings.push(finding);
        fire({ reviewId: 'demo', type: 'finding', payload: finding });
        fire({ reviewId: 'demo', type: 'discussion', payload: discussions[di] });
        return finding;
      },
      // 模拟原子 PR review 提交:success 标记待提交项 submitted 并回推;invalid/failed 不改状态
      submit: async () => {
        await new Promise((r) => setTimeout(r, 700));
        if (forceSubmit === 'invalid')
          return { status: 'invalid', message: 'pipeline.ts:20 不在最新 diff 的新增侧。' };
        if (forceSubmit === 'failed')
          return { status: 'failed', message: 'gh 认证已过期。' };
        const url = 'https://github.com/xieziyu/podcast-go/pull/482#pullrequestreview-1';
        const pending = findings.filter((f) => isSubmittable(f, review.currentRound));
        for (const f of pending) {
          const next = {
            ...f,
            submission: 'submitted' as const,
            submittedUrl: url,
            submittedRound: review.currentRound,
            updatedAt: Date.now(),
          };
          emit(next);
        }
        return { status: 'success', url, submittedCount: pending.filter(hasAnchor).length };
      },
      openInBrowser: async () => {
        const url = 'https://github.com/xieziyu/podcast-go/pull/482';
        window.open(url, '_blank', 'noopener');
        return { ok: true, url };
      },
      resolveFilePath: async (_id, path) => review.repoPath
        ? { ok: true, path: `${review.repoPath}/${path}` }
        : { ok: false, message: '此审核未关联本地仓库' },
      openInEditor: async (_id, path) => {
        if (!review.repoPath) return { ok: false, message: '此审核未关联本地仓库' };
        if (diff.some((file) => file.path === path && file.status === 'deleted')) {
          return { ok: false, message: '本地文件不存在，可能已删除或当前工作区未包含此文件' };
        }
        return { ok: true };
      },
      getUiState: async () => reviewUiState,
      getActiveScope: async () => activeScope,
      setActiveScope: async (_r, scope) => {
        activeScope = scope;
      },
      saveUiState: async (_r, state) => {
        reviewUiState = state;
      },
      updateFinding: async (_r, input) => {
        const f = findings.find((x) => x.id === input.findingId)!;
        const next = editFinding(f, input, review.currentRound);
        emit(next);
        return next;
      },
      onEvent: (handler) => {
        listeners.add(handler);
        // 状态栏那枚上下文环只有收到 token-usage 才出现;给一发真实量级的数(gpt-5.6 有效窗口 258,400)
        if (!usageSimulated) {
          usageSimulated = true;
          setTimeout(
            () => fire({ reviewId: 'demo', type: 'agent', payload: { kind: 'token-usage', used: 62_732, cumulative: 1_161_165, total: 258_400 } }),
            300,
          );
        }
        // ?scan:回放一串真实构成的 agent 动作(rollout 里 get_file 占大头,夹着 rg 检索与上报),
        // 用于自查实时行、动作流与取证覆盖。每条都发 started + completed 两拍,与真实事件流同形。
        if (asScanning && !activitySimulated) {
          activitySimulated = true;
          // 收窄到活动那三支:宽成 AgentEvent 后 { ...ev, status } 会被当成往 turn-started 上塞字段
          type ActivityEvent = Extract<AgentEvent, { kind: 'tool-call' | 'command' | 'web-search' }>;
          const acts: ActivityEvent[] = [
            { kind: 'tool-call', server: 'duetlens', tool: MCP_TOOL.getDiff, status: 'inProgress' },
            { kind: 'tool-call', server: 'duetlens', tool: MCP_TOOL.getFile, status: 'inProgress', args: { path: 'src/worker.rs' } },
            { kind: 'command', command: 'rg -n "spawn_blocking" src/', status: 'inProgress', actions: [{ type: 'search', query: 'spawn_blocking', path: 'src/' }] },
            { kind: 'tool-call', server: 'duetlens', tool: MCP_TOOL.getFile, status: 'inProgress', args: { path: 'src/renderer/screens/review/tree.ts' } },
            { kind: 'web-search', query: 'tokio spawn_blocking panic semantics', status: 'inProgress' },
            { kind: 'tool-call', server: 'duetlens', tool: MCP_TOOL.getFile, status: 'inProgress', args: { path: 'styles/app.css' } },
            { kind: 'tool-call', server: 'duetlens', tool: MCP_TOOL.reportFinding, status: 'inProgress', args: { severity: 'medium', title: '阻塞调用没走 spawn_blocking', file: 'src/worker.rs' } },
          ];
          acts.forEach((ev, i) => {
            const at = 400 + i * 1200;
            setTimeout(() => fire({ reviewId: 'demo', type: 'agent', payload: ev }), at);
            const done: ActivityEvent =
              ev.kind === 'web-search'
                ? { ...ev, status: 'completed' }
                : { ...ev, status: 'completed', durationMs: 400 + i * 260 };
            setTimeout(() => fire({ reviewId: 'demo', type: 'agent', payload: done }), at + 700);
          });
        }
        // ?scan&round=retrying:扫描期插一串 agent 退避重试事件,自查进度条的重试提示。
        // 只排一次 —— StrictMode 双挂载会订阅两次,不设闸门次数就会翻倍。
        if (asRetrying && !retrySimulated) {
          retrySimulated = true;
          for (const n of [1, 2, 3])
            setTimeout(
              () =>
                fire({
                  reviewId: 'demo',
                  type: 'agent',
                  payload: {
                    kind: 'turn-retrying',
                    turnId: 't1',
                    error: 'stream disconnected: 503 Service Unavailable',
                    errorKind: 'server-overloaded',
                  },
                }),
              n * 900,
            );
        }
        return () => listeners.delete(handler);
      },
      onStartProgress: (handler) => {
        startListeners.add(handler);
        return () => startListeners.delete(handler);
      },
    },
    notifications: {
      onOpenReview: (handler) => {
        openReviewListeners.add(handler);
        return () => openReviewListeners.delete(handler);
      },
      onInApp: (handler) => {
        inAppListeners.add(handler);
        return () => inAppListeners.delete(handler);
      },
    },
    /**
     * 预览没有 Electron 菜单,⌘W 到不了这里(浏览器自己吃掉)。改用一个自定义 DOM 事件
     * 顶替那条回推,便于在预览面板里验渲染层这半边:`dispatchEvent(new Event('preview:close-tab'))`。
     */
    window: {
      close: async () => {
        // eslint-disable-next-line no-console
        console.log('[preview] window.close()');
      },
      onCloseTab: (handler) => {
        const listener = () => handler();
        globalThis.addEventListener('preview:close-tab', listener);
        return () => globalThis.removeEventListener('preview:close-tab', listener);
      },
    },
    ui: {
      getSettings: async () => uiSettings,
      saveSettings: async (s) => {
        uiSettings = s;
      },
      listEditors: async () => EDITOR_IDS.map((id) => ({ id, icon: null })),
    },
    // ?upd=current|checking|downloading|ready|error|unsupported(缺省 current)
    update: {
      getStatus: async () => updateStatus,
      check: async () => {
        updateStatus = { phase: 'checking' };
        fireUpdate();
        setTimeout(() => {
          updateStatus = { phase: 'current' };
          fireUpdate();
        }, 900);
      },
      install: async () => undefined,
      onStatus: (handler) => {
        updateListeners.add(handler);
        return () => updateListeners.delete(handler);
      },
    },
    agent: {
      // 预览无 codex:回一组假模型证明下拉渲染(真实里走 model/list)
      listModels: async (agent) =>
        agent === 'pi'
          ? [
              { model: 'anthropic/claude-opus-5', id: 'anthropic/claude-opus-5', displayName: 'Claude Opus 5 (anthropic)', description: 'anthropic · 1000K ctx · $5/$25 每百万 token', isDefault: true },
              { model: 'anthropic/claude-sonnet-5', id: 'anthropic/claude-sonnet-5', displayName: 'Claude Sonnet 5 (anthropic)', description: 'anthropic · 1000K ctx · $2/$10 每百万 token', isDefault: false },
              { model: 'openai/gpt-5', id: 'openai/gpt-5', displayName: 'GPT-5 (openai)', description: 'openai · 400K ctx · $1.25/$10 每百万 token', isDefault: false },
            ]
          : [
              { model: 'gpt-5.6-sol', id: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol', description: '最新旗舰编码模型', isDefault: true },
              { model: 'gpt-5.6-terra', id: 'gpt-5.6-terra', displayName: 'GPT-5.6-Terra', description: '更快的日常模型', isDefault: false },
            ],
    },
    source: {
      // 预览态经 ?entry-state 切换:gh-auth(未登录)/ pr-error(解析失败)/ path-mismatch(remote 不匹配)
      checkGhAuth: async () => params.get('entry-state') !== 'gh-auth',
      previewPr: async (ref) => {
        if (params.get('entry-state') === 'pr-error') throw new Error('该 PR 不存在,或你没有访问权限。');
        const num = Number(ref.match(/(\d+)/)?.[1] ?? 482);
        const hit = OPEN_PRS.find((p) => p.number === num);
        return {
          nwo: 'xieziyu/podcast-go',
          number: num,
          title: hit?.title ?? 'feat: streaming transcode',
          author: hit?.author ?? 'ryan',
          additions: hit?.additions ?? 188,
          deletions: hit?.deletions ?? 41,
          changedFiles: 6,
          url: `https://github.com/xieziyu/podcast-go/pull/${num}`,
          baseRef: 'main',
        };
      },
      listOpenPrs: async () => OPEN_PRS,
      // 默认演示一条 3 层的 stacked PR;?entry-state=flat-pr 回到非 stacked(只有一环 = 自己的 base)
      prBaseChain: async () => {
        await new Promise((r) => setTimeout(r, 300));
        if (params.get('entry-state') === 'flat-pr')
          return [{ ref: 'main', number: null, title: null, isDefaultBranch: true }];
        // ?entry-state=stack-lts 演示栈底不是默认分支(长期维护分支,没有以它为 head 的 open PR)
        const bottom =
          params.get('entry-state') === 'stack-lts'
            ? { ref: 'release/1.x', number: null, title: null, isDefaultBranch: false }
            : { ref: 'main', number: null, title: null, isDefaultBranch: true };
        return [
          { ref: 'feat/base-picker-ui', number: 481, title: 'feat(entry): base 选择器', isDefaultBranch: false },
          { ref: 'feat/source-base', number: 480, title: 'feat(source): 让 diff base 可选', isDefaultBranch: false },
          bottom,
        ];
      },
      // ?entry-state=many-commits 演示 30 条的长列表(浮层定高 / 筛选框可用);
      // capped-commits 拉满 GitHub 的封顶值,验「仅显示最近 250 个提交」那行提示;
      // commits-error 第一次抛错、重试即成功 —— 错误态与重试闭环都要能走完,
      // 一直抛的话验不出「重试成功后错误态清干净」这半边
      listPrCommits: async () => {
        await new Promise((r) => setTimeout(r, 300));
        const state = params.get('entry-state');
        if (state === 'commits-error' && !commitsErrorSpent) {
          commitsErrorSpent = true;
          throw new Error('拉取 PR 提交列表失败:API rate limit exceeded(HTTP 403)');
        }
        if (state !== 'many-commits' && state !== 'capped-commits') return PR_COMMITS;
        return Array.from({ length: state === 'capped-commits' ? PR_COMMITS_CAP : 30 }, (_, i) => ({
          // 第 7 条与第 6 条**刻意共享 7 位前缀**:短 sha 一旦被当成候选身份,
          // 这两行就会共用 React key、且回查会取错另一条。自查要能真的撞上这一下
          oid: i === 6 ? `${fakeOid(5).slice(0, 7)}${fakeOid(6).slice(7)}` : fakeOid(i),
          headline: `refactor(module-${i + 1}): drop the legacy adapter path`,
          author: i % 3 === 0 ? 'mia' : 'ryan',
          committedDate: new Date(now - (31 - i) * 3600_000).toISOString(),
          isMerge: i === 11,
        }));
      },
      // entry-state=infer 演示粘贴 PR 后自动反推本地 clone;默认不命中(留空路径)
      inferLocalRepo: async () => (params.get('entry-state') === 'infer' ? '/Users/dev/podcast-go' : null),
      getRepoRemote: async () => ({
        nwo: params.get('entry-state') === 'path-mismatch' ? 'xieziyu/other-service' : 'xieziyu/podcast-go',
      }),
      // entry-state:no-branches 演示没有领先 base 的分支(选择器禁用);many-branches 演示长列表(浮层定高/上翻)
      // 留一点延迟:列举中途切走仓库/模式的竞态,只有异步才复现得出来
      listLocalBranches: async (repoPath, base) => {
        await new Promise((r) => setTimeout(r, 400));
        const state = params.get('entry-state');
        const branches = [
          { name: repoPath === linkedCheckout ? linkedBranch : 'feat/stream-transcode', isHead: true, ahead: 4, updatedAt: Date.now() - 12 * 60_000, subject: 'wire streaming encoder' },
          { name: 'fix/feed-encoding', isHead: false, ahead: 2, updatedAt: Date.now() - 3 * 3600_000, subject: 'guard non-utf8 titles' },
          // 默认分支自己也在库里:换个 base 就该能审它(后端按 base 剔除,见下面的 filter)
          { name: 'main', isHead: false, ahead: 0, updatedAt: Date.now() - 26 * 3600_000, subject: 'release 2.0' },
          ...(state === 'many-branches'
            ? Array.from({ length: 14 }, (_, i) => ({
                name: `chore/cleanup-${i + 1}`,
                isHead: false,
                ahead: (i % 5) + 1,
                updatedAt: Date.now() - (i + 1) * 7 * 3600_000,
                subject: `drop dead code in module ${i + 1}`,
              }))
            : []),
        ];
        return {
          base: base ?? 'main',
          // 探测值恒为 main:换 base 后它不该跟着变(那正是「用户选的冒充自动探测的」那个 bug)
          detectedBase: 'main',
          // 常见默认分支 + 本地分支(stacked 的本地分支要能互为 base)。
          // **含被审分支自己** —— 后端就是这么列的,UI 必须把它滤掉(选中它会连审核目标一起换掉)
          baseCandidates: [
            'main', 'develop', 'release/2.0', 'feat/stream-transcode', 'fix/feed-encoding', 'chore/proto-bump',
          ],
          // **等于 base 的那条要剔掉** —— 后端就是这么列的(自己不能和自己 diff),
          // 于是「换 base 才能审到默认分支」这条路径在预览里也真实存在
          branches: state === 'no-branches' ? [] : branches.filter((b) => b.name !== (base ?? 'main')),
        };
      },
      // base(或钉住的 commit)换一条,改动面就该跟着变;按选择派生一组稳定的假数,让联动看得见。
      // 钉了 commit 时数明显更小 —— 一个提交的改动面本就该远小于整个 PR,数没变小就是没重算
      diffStat: async (input) => {
        await new Promise((r) => setTimeout(r, 260));
        if (input.source === 'gitbutler-vbranch' && input.ref === linkedBranch && input.repoPath !== mainCheckout) {
          throw new Error('虚拟分支必须从主工作区计量');
        }
        if (input.headRef) {
          const s = [...input.headRef].reduce((n, c) => n + c.charCodeAt(0), 0);
          return { files: 1 + (s % 4), additions: 6 + (s % 40), deletions: 1 + (s % 12) };
        }
        const seed = [...(input.baseRef ?? 'default')].reduce((n, c) => n + c.charCodeAt(0), 0);
        return { files: 3 + (seed % 22), additions: 120 + (seed % 700), deletions: 18 + (seed % 130) };
      },
      // entry-state=no-gb 演示普通 git 分支模式;gb-degraded 演示 HEAD 在 workspace 但 but 不可用
      inspectRepo: async (repoPath) => {
        const count = (inspectionCounts.get(repoPath) ?? 0) + 1;
        inspectionCounts.set(repoPath, count);
        await new Promise((r) => setTimeout(r, 250));
        const linked = repoPath === linkedCheckout;
        const gitbutler: GitButlerStatus = {
          isWorkspace: true,
          repoPath: linked ? mainCheckout : repoPath,
          repoName: 'podcast-go',
          // gb-no-target:读不到 workspace 目标分支。此时独立 lane 那条的 base 候选**合法地为空**,
          // 是「换分支后旧 base 必须清掉」唯一没有候选可判的场景
          targetRef: entryState === 'gb-no-target' ? null : 'origin/main',
          // 三层才够用:两层时栈顶只有一个候选、而它就是默认档,选不出「非默认 base」这个状态
          branches: [
            { name: 'virtual/streaming', fileCount: 7, commitCount: 2, hasUncommitted: true, stackId: 'g0', stackOrder: 0 },
            { name: 'virtual/api-cleanup', fileCount: 3, commitCount: 1, hasUncommitted: true, stackId: 'g0', stackOrder: 1 },
            { name: 'virtual/proto-bump', fileCount: 1, commitCount: 1, hasUncommitted: false, stackId: 'g0', stackOrder: 2 },
            // fileCount: null = 计量失败(如与同名 tag 冲突),界面必须说「未知」而不是画成空分支
            { name: 'virtual/docs-pass', fileCount: null, commitCount: 1, hasUncommitted: false, stackId: 'h0', stackOrder: 0 },
          ],
        };
        if (withWorktrees && gitbutler.repoPath === mainCheckout) {
          const missingBase = worktreeRefresh === 'base-missing' && count > 1;
          const worktree = {
            name: linkedBranch,
            baseCommit: worktreeRefresh === 'base' && count > 1
              ? '0fab932de70c98437784d08777c1ae4ef72e870f'
              : missingBase ? null : linkedBase,
          };
          if (worktreeRefresh !== 'remove' || count === 1) {
            gitbutler.branches.push({ name: linkedBranch, fileCount: 6, commitCount: 2, hasUncommitted: true, stackId: 'w0', stackOrder: 0, worktree });
            if (!missingBase) {
              gitbutler.branches.push({ name: 'virtual/worker-base', fileCount: 2, commitCount: 1, hasUncommitted: false, stackId: 'w0', stackOrder: 1, worktree });
            }
          }
          gitbutler.branches.push({
            name: 'virtual/notes-worktree', fileCount: 1, commitCount: 1, hasUncommitted: false,
            stackId: 'w1', stackOrder: 0, worktree: { name: 'virtual/notes-worktree', baseCommit: null },
          });
          if (worktreeRefresh === 'fill' && count === 1) gitbutler.branches = [];
        }
        const base = { repoPath, repoName: 'podcast-go', isGit: true, gitbutler: null, degraded: null } as const;
        // ?repo=gone 演示目录已被移走/删除(git rev-parse 失败即 isGit=false)
        if (params.get('repo') === 'gone')
          return { ...base, isGit: false, head: null, mode: 'local' };
        if (entryState === 'no-gb' || entryState === 'no-branches' || entryState === 'many-branches')
          return { ...base, head: 'feat/stream-transcode', mode: 'local' };
        if (entryState === 'gb-degraded')
          return { ...base, head: 'gitbutler/workspace', mode: 'local', degraded: 'but-missing' };
        if (withWorktrees && worktreeRefresh === 'degrade' && count === 2)
          return { ...base, head: linked ? linkedBranch : 'gitbutler/workspace', mode: 'local' };
        return { ...base, head: linked ? linkedBranch : 'gitbutler/workspace', mode: 'gitbutler', gitbutler };
      },
      listRepoPaths: async () => [
        mainCheckout,
        ...(withWorktrees ? [linkedCheckout] : []),
        '/Users/dev/GitHub/backend-podcast-node',
        '/Users/dev/duetlens',
        '/Users/dev/GitHub/xiaoyuzhou/xyz-web',
      ],
    },
    prompt: {
      get: async (cwd) => buildPromptView(cwd),
      // ?prompt=save-error 模拟写盘失败(目录只读 / 磁盘满),自查失败态与 draft 保留
      save: async (input) => {
        if (params.get('prompt') === 'save-error')
          throw new Error("EACCES: permission denied, open '/repo/.duetlens/review.md'");
        // ?prompt=slow-save 撑开写盘窗口:保存在途时切层另开编辑器的竞态,只有异步才复现得出来
        if (params.get('prompt') === 'slow-save') await new Promise((r) => setTimeout(r, 8000));
        promptLayers[input.layer] = { ...input.sections };
        return buildPromptView(input.cwd);
      },
    },
    dialog: {
      // 预览无原生目录选择器:回一个假路径,让入口的本地/vbranch 选择流程能继续跑
      pickDirectory: async () => '~/Projects/podcast-go',
      pickFile: async () => '/opt/homebrew/bin/codex',
      // 浏览器里无原生保存对话框:用 <a download> 下载作预览替身,回一个假路径证明闭环
      saveTextFile: async (defaultName, content) => {
        const blob = new Blob([content], { type: 'text/markdown' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = defaultName;
        a.click();
        URL.revokeObjectURL(a.href);
        return `~/Downloads/${defaultName}`;
      },
    },
  };
  (window as unknown as { duetlens: DuetlensApi }).duetlens = api;
}
