import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Discussion, Finding, FindingProposal, Message, Review, ReviewIntensity, Severity, Triage, UiSettings } from '@shared/domain';
import { AGENT_LABELS, DEFAULT_UI_SETTINGS, INTENSITY_LABELS, isUnscanned, VERDICT_LABELS } from '@shared/domain';
import type { DiffFile } from '@shared/diff';
import type {
  AddFindingInput,
  DiscussionAnchor,
  FindingEditInput,
  LiveCapacity,
  ReviewScopes,
  ReviewStartStage,
} from '@shared/ipc';
import { useSettings } from '../settings/SettingsProvider';
import { SourceIcon } from '../components/SourceIcon';
import { parsePrRefLoose, sourceTitleRest } from '../review/source-ref';
import { useIsActiveTab } from '../review/TabVisibility';
import { useReviewStream, type ReplyStream } from '../review/useReviewStream';
import { useReviewUiState } from '../review/useReviewUiState';
import { FileTree } from './review/FileTree';
import { ExternalIcon, FileActionsProvider, OpenEditorButton } from './review/FileActions';
import { DiffPane, type DiffView } from './review/DiffPane';
import { DiscussionTab } from './review/DiscussionTab';
import type { UnsentDraft } from './review/Composer';
import { SummaryTab } from './review/SummaryTab';
import { ScanProgressBar } from './review/ScanProgressBar';
import { ScanActivityFeed } from './review/ScanActivity';
import { coveredFiles, type Activity } from './review/scan-activity';
import { deriveScanSteps } from './review/scan-progress';
import { KbdHelp } from '../components/KbdHelp';
import {
  CAPACITY_POLL_MS,
  CapacityNotice,
  isAtCapacity,
  isLiveSessionLimit,
  stripLimitCode,
} from '../components/CapacityNotice';
import { LensScanArt } from '../components/LensScanArt';
import { Resizer } from './review/Resizer';
import { ReviewStatusBar } from './review/StatusBar';
import { describeRoundError, describeSendFailure } from './review/round-error';
import { RerunPanel } from './review/RerunPanel';
import { ScopeSwitcher } from './review/ScopeMenu';
import { newStartId, roundSteps, StartSteps, type StartStep } from '../components/StartProgress';
import { LaunchError } from './review/LaunchError';
import { isRerunKey, primaryModifier } from '../keys';
import { LogoMark } from '../components/LogoMark';
import { Wordmark } from '../components/Wordmark';
import {
  currentResolution,
  currentVerdict,
  isFixedResolved,
  isNewThisRound,
  isSettled,
  isWontFixThisRound,
  roundSummary,
} from './review/rounds';
import { isSubmittable } from '@shared/github-review';
import './ReviewScreen.css';
import './review/review-syntax.css';

const LEFT_MIN = 180;
const LEFT_MAX = 460;
const RIGHT_MIN = 300;
const RIGHT_MAX = 620;

type RightTab = 'discussion' | 'findings' | 'summary';

/** 去掉一个键;键不在就原样返回,避免白白换掉引用触发下游重渲染。 */
function dropKey<T>(map: Record<string, T>, key: string): Record<string, T> {
  if (!(key in map)) return map;
  const rest = { ...map };
  delete rest[key];
  return rest;
}

const RIGHT_TABS: RightTab[] = ['discussion', 'findings', 'summary'];
const isRightTab = (t: string | null): t is RightTab => t !== null && RIGHT_TABS.includes(t as RightTab);

/**
 * 一枚 tab 里的范围绑定。tab 认的始终是 PR 容器那条 review,屏内看的可以是它的某个提交范围 ——
 * 两者是**两条 review 行**(各自的 diff / 轮次 / findings / 会话),故三栏整体跟着切,不做合并。
 */
export interface ScopeBinding {
  /** 当前停在哪个 commit;null = 整个 PR */
  activeSha: string | null;
  /** 正在拉取 diff 的那个范围;非 null 期间左/中栏内联占位 */
  pending: string | null;
  error: string | null;
  onPick: (sha: string | null) => void;
  /** 前后切一个范围(⌥↑ / ⌥↓);到头不回环 */
  onStep: (delta: 1 | -1) => void;
  onDismissError: () => void;
  /** 范围列表;拉取归外壳,免得三栏按范围重挂时跟着重拉一次(chip 的 k/N 会跟着闪) */
  scopes: ReviewScopes | null;
  scopesLoading: boolean;
  scopesError: string | null;
  onReloadScopes: () => void;
}

/**
 * review 屏的外壳:把「这枚 tab 是哪条 PR」与「屏上正在看哪个范围」分开。
 *
 * 范围切换会换掉整棵三栏的数据源(diff / findings / 讨论 / 已看进度),故按范围 id 重挂 ——
 * 与换 review 同一条约定(见 App 的 key):屏内本地态全锚在「这一份改动面」上,
 * 逐项 reset 的清单没法保证不漏,而漏一项就是把上一个范围的行号写到这一个上。
 */
export function ReviewScreen(props: {
  reviewId: string | null;
  onOpenSubmit?: () => void;
  focusRequest?: { id: string } | null;
  onFocusHandled?: () => void;
  rerunRequest?: { reviewId: string } | null;
  onRerunHandled?: () => void;
  onOpenReview?: (reviewId: string) => void;
  onUnsavedChange?: (hasUnsaved: boolean) => void;
  /** 屏上正在看的那条 review 变了(切范围);提交/导出屏与重跑请求都要认这一条 */
  onScopeChange?: (scopeReviewId: string) => void;
  /** 要落到哪个提交范围上(通知里的 reviewId 是子行时由 App 下发);兑现一次即消费 */
  scopeRequest?: { reviewId: string; sha: string } | null;
  onScopeHandled?: () => void;
}) {
  const { reviewId, onScopeChange, scopeRequest, onScopeHandled } = props;
  // 容器那条 review 只为判断「这枚 tab 有没有范围可切」;三栏的数据源在 ReviewPane 里各自拉。
  const [container, setContainer] = useState<Review | null>(null);
  // undefined = 还没读到上次停在哪(此时先按整个 PR 画,避免首帧闪一下别的范围)
  const [activeSha, setActiveSha] = useState<string | null | undefined>(undefined);
  const [scopeId, setScopeId] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [scopeError, setScopeError] = useState<string | null>(null);
  // 已开过的范围 → 子 review id;同一 tab 内切回去不必再问一次后端
  const opened = useRef(new Map<string, string>());
  const shaListRef = useRef<string[]>([]);
  const [scopes, setScopes] = useState<ReviewScopes | null>(null);
  const [scopesLoading, setScopesLoading] = useState(false);
  const [scopesError, setScopesError] = useState<string | null>(null);
  const scopesReqRef = useRef(0);
  /**
   * openScope 的请求代次:一次切换要落 pending / activeSha / scopeId 三处,慢的那一次回来
   * 会把 chip 与三栏指到不同范围,所以只认最后一次起飞的结果。
   */
  const reqRef = useRef(0);
  /**
   * 落位已为哪个 sha 发过请求。守卫必须落在 ref 上:失败时 pending 落回 null 恰恰是那个
   * effect 的依赖变化,只看 pending / scopeId 就成了「拉一次、失败、再拉一次」的死循环
   * (每次都是一趟真的 gh);而 setPending 落地前 effect 再跑一次也会并发发出两次请求。
   */
  const landed = useRef<string | null>(null);

  // 只有顶层、未钉死在某个 commit 上的 PR 才是容器(见 ReviewManager.requireContainer)
  const isContainer =
    container?.source === 'github-pr' && !container.headRef && !container.parentReviewId;

  useEffect(() => {
    if (!reviewId) return;
    let alive = true;
    setContainer(null);
    setActiveSha(undefined);
    setScopeId(null);
    setPending(null);
    setScopeError(null);
    setScopes(null);
    setScopesError(null);
    opened.current = new Map();
    shaListRef.current = [];
    reqRef.current += 1;
    landed.current = null;
    void window.duetlens.review.get(reviewId).then((r) => alive && setContainer(r));
    void window.duetlens.review
      .getActiveScope(reviewId)
      .then((s) => alive && setActiveSha(s))
      .catch(() => alive && setActiveSha(null));
    return () => {
      alive = false;
    };
  }, [reviewId]);

  // 切到某个范围:先拉它的 diff(已开过的直接命中缓存),拿到子行 id 再换屏。
  // **失败留在原范围** —— 半路把三栏清空换成一句错误,等于把正在读的那份 diff 也一并收走。
  const goScope = useCallback(
    (sha: string | null) => {
      if (!reviewId || !isContainer) return;
      setScopeError(null);
      if (sha === null) {
        reqRef.current += 1;
        setPending(null);
        setActiveSha(null);
        setScopeId(null);
        void window.duetlens.review.setActiveScope(reviewId, null);
        return;
      }
      const known = opened.current.get(sha);
      if (known) {
        reqRef.current += 1;
        setPending(null);
        setActiveSha(sha);
        setScopeId(known);
        void window.duetlens.review.setActiveScope(reviewId, sha);
        return;
      }
      // 在途时再点即以新的为准:占位直接换成新 sha,不先撤(撤了就闪一下原范围的三栏)
      const seq = (reqRef.current += 1);
      setPending(sha);
      void window.duetlens.review
        .openScope(reviewId, sha)
        .then((child) => {
          if (reqRef.current !== seq) return;
          opened.current.set(sha, child.id);
          setActiveSha(sha);
          setScopeId(child.id);
        })
        .catch((e: unknown) => {
          if (reqRef.current !== seq) return;
          setScopeError((e as Error).message ?? String(e));
        })
        .finally(() => {
          if (reqRef.current !== seq) return;
          setPending(null);
        });
    },
    [reviewId, isContainer],
  );

  // 进屏时按记住的范围落位:子行已经在库里,openScope 只是回查一次。
  useEffect(() => {
    if (!reviewId || !isContainer || activeSha === undefined || activeSha === null) return;
    if (scopeId || pending || landed.current === activeSha) return;
    // 有未兑现的落位请求就让给它:两条同时拉,谁后到谁说了算,屏上落在哪个范围就成了随机的
    if (scopeRequest) return;
    const seq = (reqRef.current += 1);
    landed.current = activeSha;
    setPending(activeSha);
    void window.duetlens.review
      .openScope(reviewId, activeSha)
      .then((child) => {
        if (reqRef.current !== seq) return;
        opened.current.set(activeSha, child.id);
        setScopeId(child.id);
      })
      .catch((e: unknown) => {
        if (reqRef.current !== seq) return;
        setScopeError((e as Error).message ?? String(e));
      })
      .finally(() => {
        if (reqRef.current !== seq) return;
        setPending(null);
      });
  }, [reviewId, isContainer, activeSha, scopeId, pending, scopeRequest]);

  // 通知点开的是某个提交范围时,把屏落到它上面 —— tab 那半边身份已由 App 归到容器。
  // 等 active_scope 读到再兑现:先兑现的话,那条回来的记忆会把刚落好的范围顶回去。
  useEffect(() => {
    if (!scopeRequest || !isContainer || activeSha === undefined) return;
    goScope(scopeRequest.sha);
    onScopeHandled?.();
  }, [scopeRequest, isContainer, activeSha, goScope, onScopeHandled]);

  // ⌥↑ / ⌥↓ 沿弹层里的行序走(新→旧),与人在弹层里按 ↑↓ 看到的方向一致;没拉过列表就只能不动。
  const onStep = useCallback(
    (delta: 1 | -1) => {
      const list = shaListRef.current;
      if (!list.length) return;
      const at = activeSha ? list.indexOf(activeSha) : -1;
      // 整个 PR 排在所有提交之前:从它往下即最新的那个提交,往上则到头
      const next = at < 0 ? (delta > 0 ? 0 : -1) : at + delta;
      if (next < -1 || next >= list.length) return;
      goScope(next < 0 ? null : list[next]);
    },
    [activeSha, goScope],
  );

  /**
   * 范围列表拉在外壳而不是切换器里:切换器挂在按范围重挂的三栏中,搁在那里等于每切一次范围
   * 就重拉一次(chip 的 k/N 也跟着闪一下)。而这份列表只随 PR 变,与看的是哪个范围无关。
   */
  const loadScopes = useCallback(() => {
    if (!reviewId || !isContainer) return;
    const seq = (scopesReqRef.current += 1);
    setScopesLoading(true);
    setScopesError(null);
    void window.duetlens.review
      .listScopes(reviewId)
      .then((s) => {
        if (scopesReqRef.current !== seq) return;
        setScopes(s);
        shaListRef.current = s.commits.map((c) => c.commit.oid).reverse();
      })
      .catch((e: unknown) => {
        if (scopesReqRef.current !== seq) return;
        setScopesError((e as Error).message ?? String(e));
      })
      .finally(() => {
        if (scopesReqRef.current !== seq) return;
        setScopesLoading(false);
      });
  }, [reviewId, isContainer]);

  /**
   * 进屏即拉一次。挂载就拉是有代价的(一次 gh 往返),但换来两件不能没有的东西:chip 上的
   * 「N 个提交 / k/N」——「整个 PR」四个字自己说不出这个 PR 还能怎么拆;以及 ⌥↑ / ⌥↓ 的
   * 提交顺序 —— 那是一条**不开弹层**的路径,要它先开一次弹层才生效等于这个键位默认是坏的。
   */
  useEffect(() => {
    loadScopes();
  }, [loadScopes]);

  const scopeReviewId = isContainer && activeSha ? scopeId : reviewId;
  useEffect(() => {
    if (scopeReviewId) onScopeChange?.(scopeReviewId);
  }, [scopeReviewId, onScopeChange]);

  const scope: ScopeBinding | null = isContainer
    ? {
        activeSha: activeSha ?? null,
        pending,
        error: scopeError,
        onPick: goScope,
        onStep,
        onDismissError: () => setScopeError(null),
        scopes,
        scopesLoading,
        scopesError,
        onReloadScopes: loadScopes,
      }
    : null;

  /**
   * 范围已经落定(此刻挂着的 pane 就是最终那一份)。定位请求要等它 —— 在容器那枚 pane 上
   * 兑现的话,请求当场被消费,而下一拍换成子行的 pane 已经没有它可用了。
   */
  const scopeSettled =
    container !== null &&
    (!isContainer || (activeSha === null ? true : activeSha !== undefined && !pending && scopeId !== null));

  return (
    <ReviewPane
      {...props}
      // 子行还没拿到之前先挂着容器那条:三栏此刻被占位盖住,只是别让整屏空一拍
      key={scopeReviewId ?? reviewId}
      reviewId={scopeReviewId ?? reviewId}
      focusRequest={scopeSettled ? props.focusRequest : null}
      scope={scope}
    />
  );
}

// 合并单顶栏 + 三栏(file tree | diff | right panel)。
function ReviewPane({
  reviewId,
  onOpenSubmit,
  focusRequest,
  onFocusHandled,
  rerunRequest,
  onRerunHandled,
  onOpenReview,
  onUnsavedChange,
  scope,
}: {
  reviewId: string | null;
  onOpenSubmit?: () => void;
  /** 外部(通知点击)请求定位到某条 discussion;每次请求换一个对象即可重触发 */
  focusRequest?: { id: string } | null;
  /** 定位已执行,请求方据此清掉它 —— 一条请求只该兑现一次 */
  onFocusHandled?: () => void;
  /** 外部(提交/导出屏的「返回 diff 并重跑」)请求进屏即弹重跑面板;认 reviewId,不认别人的请求 */
  rerunRequest?: { reviewId: string } | null;
  /** 重跑面板已弹出,请求方据此清掉它 —— 同 onFocusHandled */
  onRerunHandled?: () => void;
  /** 打开另一条 review(满载提示里的直达);不给则那几行只是纯文本 */
  onOpenReview?: (reviewId: string) => void;
  /** 屏上有「关掉就没了」的东西时上报;App 据此在关 tab 前拦一下 */
  onUnsavedChange?: (hasUnsaved: boolean) => void;
  /** 范围切换绑定;这条 review 不是 PR 容器时为 null(没有范围这回事) */
  scope?: ScopeBinding | null;
}) {
  // 多 tab 下所有已开的 review 都挂载着,只有活跃那枚可见(语义见 TabVisibility)。
  // 全局键位、定位请求、滚动位置三件事都按它收口。
  const active = useIsActiveTab();
  const rootRef = useRef<HTMLDivElement>(null);
  const {
    review,
    findings,
    discussions,
    messages,
    proposals,
    diff,
    diffReady,
    status,
    rounds,
    tokenUsage,
    lastTool,
    activity,
    retrying,
    ensureMessages,
    streams,
    addPendingMessage,
    dropMessage,
  } = useReviewStream(reviewId);
  // 轮次要早于下面的重置 effect 可见(它按 currentRound 作废跨轮失效的本地态)
  const currentRound = review?.currentRound ?? 1;
  // 布局 / diff 视图 = 全局持久化偏好(后端 ui_settings);改动去抖写回。
  const { settings, update, editors, editorsLoaded } = useSettings();
  const [activePath, setActivePath] = useState<string | null>(null);
  const [focusFindingId, setFocusFindingId] = useState<string | null>(null);
  // 定位是「请求」不是「状态」:滚走之后再点同一处,值没变则 DiffPane 的定位 effect 不会重跑,
  // 于是那次点击落空。每发起一次定位就自增,让重复定位也带得动。
  const [focusFindingNonce, setFocusFindingNonce] = useState(0);
  const requestFocusFinding = useCallback((id: string) => {
    setFocusFindingId(id);
    setFocusFindingNonce((n) => n + 1);
  }, []);
  const [activePathNonce, setActivePathNonce] = useState(0);
  // 只给「用户要求跳过去」用;DiffPane 自己滚完回报的选中文件走 setActivePath,否则会再滚一次
  const requestFocusFile = useCallback((path: string) => {
    setActivePath(path);
    setActivePathNonce((n) => n + 1);
  }, []);
  // 左栏文件检索:纯导航态不持久化;由屏持有才能在换 review 时清掉,并让 ⌘⇧F 把焦点甩进输入框
  const [fileQuery, setFileQuery] = useState('');
  const fileQueryRef = useRef<HTMLInputElement>(null);
  // 没发出去的原文(含框选发起的首问):由屏持有,才能在发起卡关掉之后仍有落脚处
  const [unsent, setUnsent] = useState<UnsentDraft[]>([]);
  const unsentSeq = useRef(0);
  // discussion 协同态:活跃线程 / 在途追问
  const [activeDiscussionId, setActiveDiscussionId] = useState<string | null>(null);
  // 每次追问在途期间占一条,记着问的是哪条线程。composer 发出即清空输入框、不锁,
  // 所以同一线程可以同时挂着几条 —— 单个 discussionId 会被先回来的那条提前清掉。
  const [sending, setSending] = useState<{ id: number; discussionId: string }[]>([]);
  const sendSeq = useRef(0);
  const awaitingReply = useMemo(() => new Set(sending.map((s) => s.discussionId)), [sending]);
  // 「问题发出去了、agent 没能回复」的线程 → 原因;就地显示在该线程末尾,不占用 composer。
  // 按线程存:两条线程各自失败时不能互相顶掉,否则先失败的那条在 UI 上凭空复原。
  const [replyFailure, setReplyFailure] = useState<Record<string, string>>({});
  // 建全局讨论是异步的,连点 / 空态连发会各建一条空线程;在途期间共用同一次创建。
  const globalPending = useRef<Promise<string> | null>(null);
  // Summary 关注主题 → 筛 Findings tab
  const [categoryFilter, setCategoryFilter] = useState<string | null>(null);
  // 键盘快捷键帮助浮层
  const [helpOpen, setHelpOpen] = useState(false);
  // 重跑确认面板
  const [rerunOpen, setRerunOpen] = useState(false);
  // 会话位满载时在跑的那几条(与入口屏同一块提示)。不进 round-error 那两张表:
  // 满载不是「这一轮跑挂了」而是根本没开跑,且要附一份现拉的动态名单,纯文案表放不下。
  const [capacity, setCapacity] = useState<LiveCapacity | null>(null);
  const [capacityBlocked, setCapacityBlocked] = useState('');
  // 状态栏「查看原因」→ 让进度条的失败卡展开并闪一下(递增即触发)
  const [revealFailure, setRevealFailure] = useState(0);
  // ⌘F diff 内检索:0 = 关;每按一次自增,DiffPane 据此把焦点抢回输入框并全选
  const [findNonce, setFindNonce] = useState(0);
  // 栏宽 + diff 视图:持久化偏好,拖拽 / 切换即写回(去抖)
  const leftW = settings.leftWidth;
  const rightW = settings.rightWidth;
  const diffView = settings.defaultDiffView;
  const setDiffView = useCallback((v: DiffView) => update({ defaultDiffView: v }), [update]);
  const setFileListView = useCallback((v: UiSettings['fileListView']) => update({ fileListView: v }), [update]);
  const onFindClose = useCallback(() => setFindNonce(0), []);
  const onShowFailure = useCallback(() => setRevealFailure((n) => n + 1), []);
  const onOpenHelp = useCallback(() => setHelpOpen(true), []);
  // per-file 已看/折叠 + 最近 tab:per-review 持久化态(后端 review_ui_state),挂载拉取 + 去抖写回
  const { viewed, collapsed, activeTab, onToggleViewed, onToggleCollapsed, expandFile, setActiveTab } =
    useReviewUiState(reviewId, settings.collapseViewedFiles);
  // tab 优先用该 review 记住的;无记忆时回落到全局默认偏好。切 tab 只写 per-review。
  const tab: RightTab = isRightTab(activeTab) ? activeTab : settings.defaultTab;
  const setTab = useCallback((t: RightTab) => setActiveTab(t), [setActiveTab]);

  // 折叠的文件整段内容都不在 DOM 里,内联卡自然也没有 —— 任何跳到代码的动作都得先把它放出来,
  // 否则滚动落空、中栏停在上一处。展开与两处状态更新同批提交,effect 跑时卡片已经在了。
  const revealFile = useCallback(
    (path: string) => {
      requestFocusFile(path);
      expandFile(path);
    },
    [requestFocusFile, expandFile],
  );

  const focusFinding = useCallback(
    (f: Finding) => {
      revealFile(f.file);
      requestFocusFinding(f.id);
      // 点 finding 亦选中其讨论线程,切到 Discussion 栏即见对话(不强制换 tab)
      setActiveDiscussionId(f.discussionId);
    },
    [revealFile, requestFocusFinding],
  );

  // 内联卡「追问」:选中该 finding 的承载线程并切到 Discussion 栏,composer 即刻可用。
  // 与 focusFinding 的区别只在强制换 tab —— 后者是定位,这里是明确要开聊。
  const discussFinding = useCallback(
    (f: Finding) => {
      expandFile(f.file);
      requestFocusFinding(f.id);
      setActiveDiscussionId(f.discussionId);
      setTab('discussion');
    },
    [expandFile, requestFocusFinding, setTab],
  );

  const discussionsRef = useRef(discussions);
  discussionsRef.current = discussions;
  const findingsRef = useRef(findings);
  findingsRef.current = findings;

  const focusDiscussion = useCallback(
    (id: string) => {
      setActiveDiscussionId(id);
      setTab('discussion');
      // 选中不同 discussion 时同步把 diff 跳到其锚点代码(点 finding 卡走 focusFinding,此处覆盖列表选择)
      const d = discussionsRef.current.find((x) => x.id === id);
      if (d?.file) revealFile(d.file);
      const f = findingsRef.current.find((x) => x.discussionId === id);
      if (f) requestFocusFinding(f.id);
    },
    [setTab, revealFile, requestFocusFinding],
  );

  // 向某条 discussion 追问:先乐观上屏 user 气泡再显打字指示(否则 IPC/续接延迟会让「回复中」抢先出现),
  // 落库后权威 message 事件替换乐观占位。
  //
  // 失败分两种,处置相反(定性见 describeSendFailure):
  //   · 没发出去 —— 清掉占位并把失败抛回发起处,原文由那张 composer 留住,用户能原样重发;
  //   · 已落库、只是没等到回复 —— 气泡得留着,失败记在该线程上就地显示。抛回去只会让人把
  //     线程里已经有的那句话再说一遍。
  const runSend = useCallback(
    async (discussionId: string, text: string) => {
      if (!reviewId) return;
      const pendingId = addPendingMessage(discussionId, text);
      const sendId = sendSeq.current++;
      setSending((prev) => [...prev, { id: sendId, discussionId }]);
      setReplyFailure((cur) => dropKey(cur, discussionId));
      try {
        await window.duetlens.review.sendMessage(reviewId, discussionId, text);
      } catch (e) {
        const failure = describeSendFailure((e as Error).message ?? String(e));
        if (!failure.sent) {
          dropMessage(discussionId, pendingId);
          throw e;
        }
        setReplyFailure((cur) => ({ ...cur, [discussionId]: failure.raw }));
      } finally {
        // 按本次发送的 id 摘除:同一线程并行的另一条可能还在等,不能一并清掉
        setSending((prev) => prev.filter((s) => s.id !== sendId));
      }
    },
    [reviewId, addPendingMessage, dropMessage],
  );

  // 叫停这一问。不动轮次与 review 状态 —— 停的只是一句追问;问题本身留在线程里,
  // 已出的半句由在途气泡定格保留(见 LiveReply)。失败原样抛回按钮就地回显。
  const onStopReply = useCallback(
    async (discussionId: string) => {
      if (!reviewId) return;
      await window.duetlens.review.stopReply(reviewId, discussionId);
    },
    [reviewId],
  );

  // 现拉一次在跑清单;已经不满(或快照拉不到)就把提示收起来。返回是否确实满载。
  const refreshCapacity = useCallback(async (): Promise<boolean> => {
    const c = await window.duetlens.review.capacity().catch(() => null);
    const full = isAtCapacity(c);
    setCapacity(full ? c : null);
    return full;
  }, []);

  // 某个动作被会话位挡下。只有**确实刷出了满载快照**才出提示 —— 名单是这块提示的全部意义,
  // 拉不到时提示不出现,调用方仍按普通失败照常呈现原文,不至于界面纹丝不动。
  const hitCapacity = useCallback(
    (blocked: string): Promise<boolean> => {
      setCapacityBlocked(blocked);
      return refreshCapacity();
    },
    [refreshCapacity],
  );

  // 没发出去的原文连同它本来要问的线程一起收着(见 UnsentDraft.discussionId);
  // 发送路径都经这里,定性文案不必各写一遍。
  const keepFailed = useCallback(
    (text: string, discussionId: string | null, e: unknown) => {
      const message = (e as Error).message ?? String(e);
      // 满载:原文照收(一个字都没发出去),但真正该看的是「在跑的是谁」那份名单;
      // 给程序认的那段码剥掉再示人。
      if (isLiveSessionLimit(message)) void hitCapacity('这条追问暂时发不出去');
      const reason = describeSendFailure(stripLimitCode(message)).raw;
      setUnsent((prev) => [...prev, { id: unsentSeq.current++, text, reason, discussionId }]);
    },
    [hitCapacity],
  );

  // 框选 / 行内 ＋ 发起 discussion:先建 user discussion(事件回推),再发出首问。
  //
  // 建线程失败原样抛回发起卡 —— 那时什么都还没建出来,原文只剩这一份(见 AnnotateComposer)。
  // 线程建成之后就不再让卡片等着了:首问要等完整一轮 turn 才有结果,为它悬着一张盖住 diff 的卡
  // 太久。此后的成败改在 Discussion 栏就地呈现,没发出去的原文进待恢复列表,一样丢不了。
  const onStartDiscussion = useCallback(
    async (anchor: DiscussionAnchor, text: string) => {
      if (!reviewId) return;
      // diff 重拉未落定时中栏仍显示上一轮内容,此刻建锚会把旧行号记到已递增的新轮次上。
      // 拦下要说话:静默 return 会让发起卡当成功关掉,写好的问题就没了。
      if (!diffReady) throw new Error('diff 正在重新拉取,等它落定再发起讨论');
      const d = await window.duetlens.review.addDiscussion(reviewId, anchor);
      setActiveDiscussionId(d.id);
      setTab('discussion');
      void runSend(d.id, text).catch((e: unknown) => keepFailed(text, d.id, e));
    },
    [reviewId, diffReady, runSend, keepFailed],
  );

  // 框选「记为 finding」:填写后新增一条 manual finding(落库回推),聚焦其内联卡。
  const onAddFinding = useCallback(
    async (anchor: DiscussionAnchor, draft: Omit<AddFindingInput, 'file' | 'line'>) => {
      if (!reviewId) return;
      // 同 onStartDiscussion:锚点必须落在当前轮的 diff 上,拦下也要说话(填好的 finding 更丢不起)
      if (!diffReady) throw new Error('diff 正在重新拉取,等它落定再新增 finding');
      const f = await window.duetlens.review.addFinding(reviewId, {
        file: anchor.file,
        line: anchor.line,
        ...draft,
      });
      requestFocusFile(f.file);
      expandFile(f.file);
      requestFocusFinding(f.id);
      setTab('findings');
    },
    [reviewId, diffReady, expandFile],
  );

  // 无锚点的全局讨论:问架构 / 问整体取舍时不该被迫先在 diff 上框一段代码充数。
  // 与框选发起共用同一条落库路径,只是不带 anchor;因此不受 diffReady 约束(没有行号可记错)。
  //
  // 在途期间只建一条:按钮连点、空态下连发两句都会打到这里,各建一条的话会永久落下几条
  // 内容相同的空线程,活跃线程还由最后返回的那个请求抢走。落库回来才放开,失败也放开
  // (用户可以再点)。
  const startGlobalDiscussion = useCallback(async (): Promise<string | null> => {
    if (!reviewId) return null;
    const pending = globalPending.current;
    if (pending) return pending;
    const started = window.duetlens.review
      .addDiscussion(reviewId)
      .then((d) => {
        setActiveDiscussionId(d.id);
        setTab('discussion');
        return d.id;
      })
      .finally(() => {
        if (globalPending.current === started) globalPending.current = null;
      });
    globalPending.current = started;
    return started;
  }, [reviewId]);

  // Discussion 栏 composer 发送:有活跃线程就追问它;空态下第一句话即开一条无锚点全局讨论。
  //
  // 失败在这里就地收住,不抛回 composer:只有这里知道这一句最终发给了哪条线程,
  // 待恢复的原文必须带着那个 id(见 UnsentDraft.discussionId)。
  const onComposerSend = useCallback(
    async (text: string) => {
      let target = activeDiscussionId;
      if (!target) {
        try {
          target = await startGlobalDiscussion();
        } catch (e) {
          keepFailed(text, null, e);
          return;
        }
        if (!target) return;
      }
      await runSend(target, text).catch((e: unknown) => keepFailed(text, target, e));
    },
    [activeDiscussionId, runSend, startGlobalDiscussion, keepFailed],
  );

  // 清空某条 discussion 的往来消息(finding 卡保留),重开讨论;落库后经事件流回推清空。
  const onClearMessages = useCallback(
    (discussionId: string) => {
      if (!reviewId) return;
      // 往来都清了,挂在这条线程上的「没等到回复」也就无所指了
      setReplyFailure((cur) => dropKey(cur, discussionId));
      void window.duetlens.review.clearDiscussion(reviewId, discussionId);
    },
    [reviewId],
  );

  const onPickCategory = (cat: string) => {
    setCategoryFilter(cat);
    setTab('findings');
  };

  const jumpToCode = (d: Discussion) => {
    if (d.file) revealFile(d.file);
    const f = findings.find((x) => x.discussionId === d.id);
    if (f) requestFocusFinding(f.id);
  };

  // 提升 user discussion 为 finding:落库后经事件回推(finding + discussion),再聚焦新 finding 就地编辑
  const onPromote = useCallback(
    async (discussionId: string) => {
      if (!reviewId) return;
      const f = await window.duetlens.review.promoteDiscussion(reviewId, discussionId);
      requestFocusFile(f.file);
      expandFile(f.file);
      requestFocusFinding(f.id);
    },
    [reviewId, expandFile],
  );

  // 写路径:落库后经 review:event 回推刷新(useReviewStream upsert),前端不本地臆造。
  const onTriage = useCallback(
    (finding: Finding, triage: Triage, reason?: string | null) => {
      if (!reviewId) return;
      void window.duetlens.review.setTriage(reviewId, finding.id, triage, reason);
    },
    [reviewId],
  );
  // 重跑:立刻返回新轮次记录,扫描后台跑;失败(如上一轮仍在扫描)由面板就地展示。
  // startId 只为把启动阶段事件回关到发起它的那个面板。
  const onRerun = useCallback(
    async ({ note, intensity, startId }: { note: string; intensity: ReviewIntensity; startId: string }) => {
      if (!reviewId) return;
      try {
        await window.duetlens.review.rerun(reviewId, { note: note || undefined, intensity, startId });
      } catch (e) {
        const message = (e as Error).message ?? String(e);
        // 满载时名单先备好,但仍把错误抛回面板:面板正盖在上面、由它就地说明原因,
        // 用户写的那段说明也还留在里面。关掉面板就能看见这块提示(见渲染处的 modalOpen)。
        if (isLiveSessionLimit(message)) {
          void hitCapacity('暂时跑不了新的一轮');
          throw new Error(stripLimitCode(message));
        }
        throw e;
      }
    },
    [reviewId, hitCapacity],
  );
  // 重试失败的当前轮:沿用同一轮号,不新增轮次;失败原因由进度条就地展示
  // 重试失败的那一轮同样要现要一个会话位,故与重跑走同一套满载提示 ——
  // 少这一支的话,唯独从失败卡按重试撞上满载时,落到屏上的还是那串英文码
  const onRetryRound = useCallback(async () => {
    if (!reviewId) return;
    try {
      await window.duetlens.review.retryRound(reviewId);
    } catch (e) {
      const message = (e as Error).message ?? String(e);
      if (isLiveSessionLimit(message)) {
        void hitCapacity('暂时跑不了新的一轮');
        throw new Error(stripLimitCode(message));
      }
      throw e;
    }
  }, [reviewId, hitCapacity]);
  // 叫停本轮机审:已上报的 findings 全留下,状态经事件回推(不本地臆造)
  const onStopScan = useCallback(async () => {
    if (!reviewId) return;
    await window.duetlens.review.stopScan(reviewId);
  }, [reviewId]);
  const onUpdate = useCallback(
    (input: FindingEditInput) => {
      if (!reviewId) return;
      void window.duetlens.review.updateFinding(reviewId, input);
    },
    [reviewId],
  );
  // agent 回写提案的三个去向。同写路径:落库后经事件回推,失败原样抛出由提案卡就地回显。
  const onApplyProposal = useCallback(
    (proposalId: string) =>
      reviewId ? window.duetlens.review.applyProposal(reviewId, proposalId) : Promise.resolve(),
    [reviewId],
  );
  const onSkipProposal = useCallback(
    (proposalId: string) =>
      reviewId ? window.duetlens.review.skipProposal(reviewId, proposalId) : Promise.resolve(),
    [reviewId],
  );
  const onUndoProposal = useCallback(
    (proposalId: string) =>
      reviewId ? window.duetlens.review.undoProposal(reviewId, proposalId) : Promise.resolve(),
    [reviewId],
  );
  // DiffPane 展开 diff 外上下文时按需拉取文件新侧全文(读不到返回 null)
  const fetchFileContent = useCallback(
    (path: string) => {
      if (!reviewId) return Promise.resolve(null);
      return window.duetlens.review.fileContent(reviewId, path);
    },
    [reviewId],
  );

  // 屏内本地态全锚在「这一条 review」上,换 review 一律作废 —— 由 App 的 key 重挂整屏做到
  // (见那里的注释)。此处不再逐项 reset:漏一项就是跨 review 写,而这份清单没法保证不漏。

  // diff 到达后默认选中首个文件
  useEffect(() => {
    if (!activePath && diff.length > 0) setActivePath(diff[0].path);
  }, [diff, activePath]);

  // 尚未机审的范围只拉了 diff,没有任何 agent 动作在跑 —— 拿 status 判会把它读成「扫描中」,
  // 于是右栏摆出扫描动画、顶栏禁掉重跑,而实际上一个 turn 都没起过。
  const unscanned = review ? isUnscanned(review) : false;
  const scanning = !unscanned && (status === 'scanning' || !status);

  // ---- 「运行机审」:对一个尚未机审的范围跑第 1 轮 ----
  //
  // 不弹面板(重跑那张面板讲的是「会带上上一轮的什么」,首轮没有那些可讲),按钮原地转阶段进度;
  // 轮次一建立,现有 scanbar 就接手了,故这里只负责开跑前那几秒。
  const [scanStartId, setScanStartId] = useState<string | null>(null);
  const [scanStage, setScanStage] = useState<ReviewStartStage>('resolve');
  const [scanError, setScanError] = useState<string | null>(null);
  const scanSteps = useMemo(() => roundSteps({ isGithub: review?.source === 'github-pr', first: true }), [review?.source]);
  useEffect(
    () =>
      window.duetlens.review.onStartProgress((p) => {
        setScanStartId((cur) => {
          if (p.startId === cur) setScanStage(p.stage);
          return cur;
        });
      }),
    [],
  );
  const onStartScan = useCallback(async () => {
    if (!reviewId) return;
    const startId = newStartId();
    setScanStartId(startId);
    setScanStage('resolve');
    setScanError(null);
    try {
      await window.duetlens.review.startScan(reviewId, { startId });
    } catch (e) {
      const message = (e as Error).message ?? String(e);
      // 满载与重跑同一套提示:名单先备好,原文剥掉给程序认的那段码再就地回显
      if (isLiveSessionLimit(message)) {
        void hitCapacity('暂时跑不了新的一轮');
        setScanError(stripLimitCode(message));
      } else setScanError(message);
    } finally {
      setScanStartId(null);
    }
  }, [reviewId, hitCapacity]);
  const scanStarting = scanStartId !== null;

  // 通知点击带 discussionId 时定位到该线程(切 Discussion 栏);兑现后即刻消费掉这条请求。
  // 不可见时**不消费**:隐藏态里滚动落空,消费掉这条请求就等于把定位吞了。攒到重新可见再兑现。
  useEffect(() => {
    if (!focusRequest || !active) return;
    // 线程列表还没到也先攒着:此刻 focusDiscussion 找不到锚点文件与那处的 finding,只切了个
    // tab,而请求已被消费,diff 再也不会跳过去。diff 落定即不再等 —— 那条线程也可能真的没了,
    // 不能为它把定位永远吊着。
    if (!discussions.some((d) => d.id === focusRequest.id) && !diffReady) return;
    focusDiscussion(focusRequest.id);
    onFocusHandled?.();
  }, [focusRequest, active, discussions, diffReady]);

  // 提交/导出屏按下「返回 diff 并重跑」后进到本屏:直接把重跑面板顶出来,兑现即消费。
  // 判据用 status 而非 scanning:重挂到 review 到达前 status 还是 undefined,按 scanning
  // 处理会把请求当"扫描中"吞掉 —— 未知就等下一次,别急着消费。而这段空窗里 review 可能已经换人,
  // 所以兑现前先核对 reviewId:不是发给这条的就只消费、不弹。
  // 同 focusRequest:不可见时不消费 —— 面板弹在看不见的地方等于没弹。
  useEffect(() => {
    if (!rerunRequest || !status || !active) return;
    if (rerunRequest.reviewId === reviewId && status !== 'scanning') setRerunOpen(true);
    onRerunHandled?.();
  }, [rerunRequest, reviewId, status, active]);

  // 满载提示停在屏上期间自查:别人的会话跑完不会有事件推到这一屏,只能自己回头问一次。
  // 不可见的 tab 不轮询 —— 看不见的提示不值得为它一直问后端。
  const capacityShown = capacity !== null;
  useEffect(() => {
    if (!capacityShown || !active) return;
    const t = window.setInterval(() => void refreshCapacity(), CAPACITY_POLL_MS);
    return () => window.clearInterval(t);
  }, [capacityShown, active, refreshCapacity]);

  // 「关掉这枚 tab 就没了」的东西上报给 App(拦截与确认在那一侧):没发出去的原文,
  // 加上两处 composer 里正在打的字。草稿文本留在各自组件里,只把「非空」这一位冒上来 ——
  // 抬文本会让这棵挂着整份 diff 的树跟着每次击键重渲染(见 useDraftFlag)。
  const [composerDraft, setComposerDraft] = useState(false);
  const [annotateDraft, setAnnotateDraft] = useState(false);
  const hasUnsaved = unsent.length > 0 || composerDraft || annotateDraft;
  const notifyRef = useRef(onUnsavedChange);
  const reportedRef = useRef(false);
  useEffect(() => {
    notifyRef.current = onUnsavedChange;
  });
  useEffect(() => {
    // 只在真值翻转时喊一次:App 侧每次渲染都换一个新回调,按值去重才不会每帧都上报。
    if (reportedRef.current === hasUnsaved) return;
    reportedRef.current = hasUnsaved;
    notifyRef.current?.(hasUnsaved);
  }, [hasUnsaved]);
  useEffect(
    () => () => {
      // 卸载即这份原文随 tab 一起没了;拦截方不该继续挂着一条永远不会被撤销的「有未保存」。
      if (reportedRef.current) notifyRef.current?.(false);
    },
    [],
  );

  // scope 每次渲染都是新对象,直接进上面那个 effect 的依赖会让全局键 handler 每帧重注册
  const stepScope = scope?.onStep;

  // 有模态压在上面时,导航键一律挂起。判据必须是**所有**打开中的模态,不能只认帮助层:
  // 重跑面板同样是带 scrim 的 dialog,漏掉它时在说明输入框里按 ⌘F 会把焦点抢到对话框背后的
  // 检索条,⌘G 还会在背后换命中并滚动 diff。DiffPane 自带的 ⌘G 也吃这同一个判据。
  const modalOpen = helpOpen || rerunOpen;

  // 全局导航快捷键:? 帮助 / ⌘1-3 切 tab / ⌘U 切 diff / ⌘F 查 diff 内容 / ⌘⇧F 聚焦过滤框 /
  // ⌘E 重跑 / Esc 关闭。
  // 导航键一律带 ⌘,所以打字时也照常生效;只有裸键 ? 要给输入框让位。
  // 编辑/发送的 ⌘↵·Esc·↵ 由各 composer/编辑器自理。
  //
  // 注册本身跟着 active 走(不是在 handler 里判):N 个 tab 都挂着,都注册的话 ⌘F / ⌘E / Esc
  // 会被连屏都不在的那几枚一起接走。
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = !!el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable);
      if (e.key === 'Escape') {
        if (helpOpen) setHelpOpen(false);
        return;
      }
      // 平台主修饰键(判据与选型见 primaryModifier):macOS 上 Ctrl+F / Ctrl+A 一类归文本控件的
      // 行内编辑,两边都收会把它们从 composer、finding 编辑框里抢走。
      const mod = primaryModifier(e);
      if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key === '?' && !typing) {
        if (!helpOpen && modalOpen) return; // 已有别的模态在前,别再叠一层帮助
        e.preventDefault();
        setHelpOpen((v) => !v);
        return;
      }
      // 重跑(键位选型见 isRerunKey)。扫描中无从重跑,与顶栏 CTA 同一判据。
      if (isRerunKey(e)) {
        if (modalOpen || scanning || unscanned) return;
        e.preventDefault();
        setRerunOpen(true);
        return;
      }
      // ⌥↑ / ⌥↓ 前后切范围,不开弹层。与其它全局键同一规矩:模态压着时让位。
      // 不带 ⌘ 的键位在输入框里要让位 —— ⌥↑ / ⌥↓ 在文本控件里是「跳到首/末行」。
      if (e.altKey && !e.metaKey && !e.ctrlKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        if (typing) return;
        if (modalOpen || !stepScope) return;
        e.preventDefault();
        stepScope(e.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      if (!mod || e.altKey || modalOpen) return; // 模态打开时不抢导航键
      const key = e.key.toLowerCase();
      if (e.shiftKey) {
        if (key === 'f') {
          e.preventDefault();
          fileQueryRef.current?.focus();
          fileQueryRef.current?.select();
        }
        return;
      }
      if (key === 'f') {
        e.preventDefault();
        setFindNonce((n) => n + 1);
      } else if (key === '1') {
        e.preventDefault();
        setActiveTab('discussion');
      } else if (key === '2') {
        e.preventDefault();
        setActiveTab('findings');
      } else if (key === '3') {
        e.preventDefault();
        setActiveTab('summary');
      } else if (key === 'u') {
        e.preventDefault();
        update({ defaultDiffView: diffView === 'unified' ? 'split' : 'unified' });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, helpOpen, modalOpen, scanning, unscanned, stepScope, diffView, update, setActiveTab]);

  // ---- 滚动位置跨隐藏保活 ----
  //
  // `display:none` 会把可滚容器的 scrollTop 清零,而"变为不可见"那一刻已经读不回原值
  // (隐藏态下几何量全是 0)。故在滚动发生时就记账,重新可见时按元素写回。
  // 元素跨隐藏一直挂载着,可以直接当键;scroll 不冒泡,只能捕获。
  const scrollMemo = useRef(new Map<Element, { top: number; left: number }>());
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onScroll = (e: Event) => {
      const el = e.target;
      if (el instanceof Element) scrollMemo.current.set(el, { top: el.scrollTop, left: el.scrollLeft });
    };
    root.addEventListener('scroll', onScroll, true);
    return () => root.removeEventListener('scroll', onScroll, true);
  }, [reviewId]);

  // 必须等 hidden 摘掉之后才写得进去(隐藏态下写 scrollTop 是空操作),而且要赶在这一帧绘出之前 ——
  // 放进 useEffect 用户就会看见先弹到顶、再跳回来的那一帧。顺带清掉已被重渲染换掉的旧节点。
  useLayoutEffect(() => {
    if (!active) return;
    for (const [el, pos] of scrollMemo.current) {
      if (!el.isConnected) {
        scrollMemo.current.delete(el);
        continue;
      }
      el.scrollTop = pos.top;
      el.scrollLeft = pos.left;
    }
  }, [active]);

  const currentRoundRec = useMemo(
    () => rounds.find((r) => r.round === currentRound) ?? null,
    [rounds, currentRound],
  );
  // 本轮失败的轮次记录 —— 进度条靠它显示断点与原因。只认当前轮:更早的失败轮已被后续轮次接手。
  const failedRound = currentRoundRec?.status === 'failed' ? currentRoundRec : null;
  // 失败后进度条**不卸载**:它是唯一能承载"断在哪、为什么断、怎么重试"的位置
  const showScanbar = scanning || failedRound !== null;
  // 进度信号必须按轮次隔离:findings 是整个 review 的累积集,拿全量当"本轮实时产出"会把
  // 上一轮的旧意见算进第 N 轮的计数里。本轮新报出的 = round === currentRound。
  const roundFindings = useMemo(
    () => findings.filter((f) => f.round === currentRound),
    [findings, currentRound],
  );
  // 同理 sessionReady 只看本轮信号(lastTool/tokenUsage 已在开轮时清空,见 useReviewStream)。
  // 落库的 agentSessionId 是这里唯一扛得住重入的信号:实时流信号随组件挂载清空,
  // 扫描中途退出再从历史进来,进度就会倒退回"建立会话"—— 后端那轮 turn 其实一直在跑。
  const sessionReady =
    lastTool != null ||
    activity.items.length > 0 ||
    tokenUsage != null ||
    roundFindings.length > 0 ||
    currentRoundRec?.agentSessionId != null;
  // 右栏扫描空态的镜片动画点亮几行 —— 与进度条同一份阶段派生,免得两处对"跑到哪一步"各说一套
  const scanLit = useMemo(
    () =>
      deriveScanSteps({
        findingCount: roundFindings.length,
        diffReady,
        sessionReady,
        failed: failedRound !== null,
      }).filter((s) => s.state === 'done').length,
    [roundFindings.length, diffReady, sessionReady, failedRound],
  );
  // 改动文件的取证覆盖。分母是本次 diff 的文件数 —— 这是唯一有诚实分母的量,
  // 但它是**覆盖面不是完成度**:agent 还会读改动之外的上下文,跑满不代表扫描结束。
  const coverage = useMemo(
    () =>
      diff.length
        ? { covered: coveredFiles(diff.map((f) => f.path), activity.paths), total: diff.length }
        : null,
    [diff, activity.paths],
  );
  // 常驻 CTA:github-pr → 提交 review(徽标=待提交数);其余 → 导出 review(徽标=保留数)
  const isGithub = review?.source === 'github-pr';
  const ctaCount = isGithub
    ? findings.filter((f) => isSubmittable(f, review.currentRound)).length
    : findings.filter((f) => f.triage !== 'dismiss').length;
  // 顶栏源标识:PR 拆成「#号 chip + 仓库 nwo 尾注」,分支 / vbranch 直接显示 ref
  const pr = isGithub ? parsePrRefLoose(review.sourceRef) : null;
  const sourceLabel = pr ? `#${pr.num}` : (review?.sourceRef ?? '…');
  // 标题去掉与 chip 重复的开头(backend 按 `<身份> · <正文>` 拼);剥空就只剩 chip
  const titleRest = review
    ? sourceTitleRest(review.source, review.sourceRef, review.title, review.headRef)
    : '';

  const statusRound = useMemo(
    () => (unscanned ? null : roundSummary(rounds, currentRound)),
    [unscanned, rounds, currentRound],
  );

  // URL 解析与打开都在 main 侧(ref 可能只有 PR 号,需借 repoPath 推断仓库)
  const openInBrowser = useCallback(() => {
    if (!reviewId) return;
    void window.duetlens.review.openInBrowser(reviewId);
  }, [reviewId]);

  if (!reviewId) {
    return (
      <div className="rev-empty" hidden={!active}>
        从入口开始一个审核。
      </div>
    );
  }

  const screen = (
    <div
      className="rev-root"
      ref={rootRef}
      // 不可见的 tab 整块退出外壳网格(display:contents 会把三块摊进 top/host/foot);
      // 只是不可见,不卸载 —— 在途回复、动作流、草稿、滚动位置都得留着。
      hidden={!active}
      style={{ ['--left-w' as string]: `${leftW}px`, ['--right-w' as string]: `${rightW}px` }}
    >
      <header className="rev-topbar">
        {/* 这条栏替掉了外壳通用顶栏,品牌要补回来,否则 review 屏左上角与其余屏不一致 */}
        <span className="brand">
          <LogoMark size={20} />
          <Wordmark />
        </span>
        <span className="tb-sep" />
        <div className="source">
          {/* github 来源整枚 chip 即「去 PR」的入口;外链图标只作可点提示,不再是唯一热区 */}
          {isGithub ? (
            <button className="srcchip link" onClick={openInBrowser} title="在浏览器中打开 PR">
              <SourceIcon source={review?.source} />
              <span className="mono ref">{sourceLabel}</span>
              <span className="ext" aria-hidden>
                <ExternalIcon />
              </span>
            </button>
          ) : (
            <span className="srcchip">
              <SourceIcon source={review?.source} />
              <span className="mono ref">{sourceLabel}</span>
            </span>
          )}
          {/* 只在改过 base 时才出:默认基线不需要解释,而非默认的那份改动面三天后回看根本认不出。
              钉了 commit 时 base 不参与定位(见 ReviewTarget.headRef),那枚 chip 也就不该出 */}
          {review?.baseRef && !review.headRef && (
            <span className="mono basechip" title={`本次改动面相对 ${review.baseRef} 计算`}>
              ← {review.baseRef}
            </span>
          )}
          {scope ? (
            <ScopeSwitcher
              prLabel={sourceLabel}
              activeSha={scope.activeSha}
              pending={scope.pending}
              onPick={scope.onPick}
              scopes={scope.scopes}
              loading={scope.scopesLoading}
              error={scope.scopesError}
              onReload={scope.onReloadScopes}
            />
          ) : (
            /* 本功能之前发起的「只审一个提交」是一条顶层 review,没有可切换的范围,
               仍按当年那枚静态标记显示 */
            review?.headRef && (
              <span
                className="mono commitchip"
                title={`仅审核 PR 中的这一个提交(${review.headRef.slice(0, 7)}),改动面相对其父提交计算`}
              >
                @ {review.headRef.slice(0, 7)}
              </span>
            )
          )}
          <span className="title">{review ? titleRest : '加载中…'}</span>
          {pr?.nwo && <span className="mono nwo">{pr.nwo}</span>}
        </div>
        <span className="spacer" />
        {/* 还没机审过就没有「上一轮」可带,重跑那颗按钮在这里指向一件不存在的事 */}
        {!unscanned && (
          <button
            className="rerun-cta"
            onClick={() => setRerunOpen(true)}
            disabled={scanning}
            title={scanning ? '本轮扫描进行中,结束后可重跑' : '带上本轮结论与你的处置,再跑一轮机审 (⌘E)'}
          >
            ↻ 重跑
          </button>
        )}
        {/* 未机审的范围里,常驻 CTA 槽位让给「运行机审」—— 那才是这一屏此刻唯一的下一步;
            但手记的 finding 已经可提交时不能把出口收走,那时仍出提交按钮 */}
        {unscanned && ctaCount === 0 ? (
          <button
            className="submit-cta run-cta"
            onClick={() => void onStartScan()}
            disabled={scanStarting || !!scope?.pending}
            title="以 PR 上下文机审这一个范围;findings 单独归在它名下"
          >
            <span className="tri">▶</span> {scanStarting ? '正在开跑…' : '运行机审'}
          </button>
        ) : (
          <button
            className="submit-cta"
            onClick={onOpenSubmit}
            disabled={!!scope?.pending}
            title={isGithub ? '进入筛选并提交 review 到 GitHub' : '导出 review 为 Markdown'}
          >
            {isGithub ? '提交 review' : '↓ 导出 review'}
            {ctaCount > 0 && <span className="cta-badge">{ctaCount}</span>}
          </button>
        )}
      </header>
      {helpOpen && <KbdHelp onClose={() => setHelpOpen(false)} />}
      {rerunOpen && (
        <RerunPanel
          review={review}
          findings={findings}
          rounds={rounds}
          onClose={() => setRerunOpen(false)}
          onRun={onRerun}
        />
      )}
      {/* 满载提示悬浮在这一屏上;有模态压着时让位给它 —— 那边正就地说明同一件事,
          两处一起出只会打架(重跑面板还会把它盖掉一半)。 */}
      {capacity && !modalOpen && (
        <CapacityNotice
          capacity={capacity}
          blocked={capacityBlocked || undefined}
          float
          onOpen={onOpenReview}
          onRefresh={() => void refreshCapacity()}
          onDismiss={() => setCapacity(null)}
        />
      )}

      <div className="rev-host">
        {/* 切范围失败:就地说一句、留在原范围 —— 半路把三栏清空换成一句错误,
            等于把正在读的那份 diff 也一并收走 */}
        {scope?.error && (
          <div className="scope-err">
            <span className="ic">✕</span>
            <span className="m">切不过去:{scope.error}</span>
            <button onClick={scope.onDismissError}>知道了</button>
          </div>
        )}
        {showScanbar && (
          <ScanProgressBar
            findingCount={roundFindings.length}
            diffReady={diffReady}
            sessionReady={sessionReady}
            currentRound={currentRound}
            failedRound={failedRound}
            agent={review?.agent ?? 'codex'}
            retrying={retrying}
            onRetry={onRetryRound}
            onStop={scanning ? onStopScan : undefined}
            revealNonce={revealFailure}
            activity={activity.items}
            coverage={coverage}
            roundStartedAt={currentRoundRec?.startedAt ?? null}
          />
        )}
        <div className="rev-main">
          {/* 拉取新范围的 diff 期间**内联占位**,不弹浮层:等待留在答案会出现的那两栏里,
              上下文(顶栏、tab、右栏)一格都不动 */}
          {scope?.pending ? (
            <div className="tree pane">
              <div className="tree-fetch">
                <span className="spin" />
                正在拉取 @{scope.pending.slice(0, 7)} 的 diff…
              </div>
            </div>
          ) : (
          <FileTree
            files={diff}
            findings={findings}
            activePath={activePath}
            onSelect={requestFocusFile}
            viewed={viewed}
            onToggleViewed={onToggleViewed}
            query={fileQuery}
            onQueryChange={setFileQuery}
            inputRef={fileQueryRef}
            view={settings.fileListView}
            onViewChange={setFileListView}
          />
          )}
          <Resizer
            cssVar="--left-w"
            capVar="--left-cap"
            width={leftW}
            min={LEFT_MIN}
            max={LEFT_MAX}
            sign={1}
            defaultWidth={DEFAULT_UI_SETTINGS.leftWidth}
            onCommit={(w) => update({ leftWidth: w })}
          />
          {scope?.pending ? (
            <div className="diff pane">
              <div className="scope-fetch">
                <span className="spin" />
                正在拉取 @{scope.pending.slice(0, 7)} 相对其父提交的 diff…
              </div>
            </div>
          ) : (
          <DiffPane
            files={diff}
            findings={findings}
            discussions={discussions}
            activePath={activePath}
            activePathNonce={activePathNonce}
            focusFindingId={focusFindingId}
            focusFindingNonce={focusFindingNonce}
            currentRound={currentRound}
            onTriage={onTriage}
            onUpdate={onUpdate}
            onStartDiscussion={onStartDiscussion}
            onAddFinding={onAddFinding}
            onDiscussFinding={discussFinding}
            onJumpFinding={focusFinding}
            onJumpDiscussion={focusDiscussion}
            fetchFileContent={fetchFileContent}
            view={diffView}
            onViewChange={setDiffView}
            viewed={viewed}
            collapsed={collapsed}
            onToggleViewed={onToggleViewed}
            onToggleCollapsed={onToggleCollapsed}
            collapseOnViewed={settings.collapseViewedFiles}
            onSelectFile={setActivePath}
            onExpandFile={expandFile}
            findNonce={findNonce}
            onFindClose={onFindClose}
            keysSuspended={modalOpen}
            onComposeDraftChange={setAnnotateDraft}
          />
          )}
          <Resizer
            cssVar="--right-w"
            capVar="--right-cap"
            width={rightW}
            min={RIGHT_MIN}
            max={RIGHT_MAX}
            sign={-1}
            defaultWidth={DEFAULT_UI_SETTINGS.rightWidth}
            onCommit={(w) => update({ rightWidth: w })}
          />
          <RightPanel
            tab={tab}
            onTab={setTab}
            grouping={settings.findingsGrouping}
            findings={findings}
            discussions={discussions}
            messages={messages}
            review={review}
            diff={diff}
            scanning={scanning}
            unscanned={unscanned}
            scopePinned={Boolean(scope?.activeSha ?? review?.headRef)}
            scanBlocked={Boolean(scope?.pending)}
            scanSteps={scanSteps}
            scanStage={scanStage}
            scanStarting={scanStarting}
            scanError={scanError}
            onStartScan={onStartScan}
            scanLit={scanLit}
            activity={activity.items}
            roundStartedAt={currentRoundRec?.startedAt ?? null}
            scanCoverage={coverage}
            currentRound={currentRound}
            onPickFinding={focusFinding}
            onTriage={onTriage}
            activeDiscussionId={activeDiscussionId}
            onSelectDiscussion={focusDiscussion}
            awaitingReply={awaitingReply}
            streams={streams}
            onStopReply={onStopReply}
            replyFailure={replyFailure}
            unsent={unsent}
            onRestoreUnsent={(d) => {
              setUnsent((prev) => prev.filter((x) => x.id !== d.id));
              // 放回输入框 = 回到这句话原本要问的线程;线程还在才切,不在就留在当前线程
              const back = d.discussionId && discussions.some((x) => x.id === d.discussionId);
              if (back && d.discussionId !== activeDiscussionId) focusDiscussion(d.discussionId!);
            }}
            onComposerSend={onComposerSend}
            onComposerDraftChange={setComposerDraft}
            onStartGlobalDiscussion={startGlobalDiscussion}
            onJumpToCode={jumpToCode}
            ensureMessages={ensureMessages}
            onPromote={onPromote}
            onClearMessages={onClearMessages}
            proposals={proposals}
            onApplyProposal={onApplyProposal}
            onSkipProposal={onSkipProposal}
            onUndoProposal={onUndoProposal}
            categoryFilter={categoryFilter}
            onClearCategory={() => setCategoryFilter(null)}
            onPickCategory={onPickCategory}
            onOpenFile={revealFile}
          />
        </div>
      </div>

      <ReviewStatusBar
        status={status}
        unscanned={unscanned}
        round={statusRound}
        agent={review?.agent ?? 'codex'}
        model={review?.model ?? null}
        effort={review?.reasoningEffort ?? null}
        tokenUsage={unscanned ? null : tokenUsage}
        lastTool={unscanned ? null : lastTool}
        failureHint={failedRound ? describeRoundError(failedRound.errorKind, review?.agent).title : null}
        onShowFailure={onShowFailure}
        onOpenHelp={onOpenHelp}
      />
    </div>
  );

  return (
    <FileActionsProvider
      reviewId={reviewId}
      repoPath={review?.repoPath}
      files={diff}
      defaultEditor={settings.defaultEditor}
      editors={editors}
      editorsLoaded={editorsLoaded}
      active={active}
    >
      {screen}
    </FileActionsProvider>
  );
}

const SEV_ORDER: Severity[] = ['high', 'medium', 'low'];
const SEV_LABEL: Record<Severity, string> = { high: 'High', medium: 'Med', low: 'Low' };

function RightPanel({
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
}: {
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
  /** 取证覆盖(改动文件已被读过的比例);与下面那个 coverage 局部量不是一回事 */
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
}) {
  const filtered = useMemo(
    () => (categoryFilter ? findings.filter((f) => (f.category ?? '未分类') === categoryFilter) : findings),
    [findings, categoryFilter],
  );
  // 已有结论的条目移出主列表 —— 它们不再是待处理的意见,留在原位只会淹没真正要看的东西。
  // 「已修复」与「作者已回应」分开两组:后者还需 reviewer 决定接不接受作者的说法。
  const fixed = useMemo(
    () => filtered.filter((f) => isFixedResolved(f, currentRound)),
    [filtered, currentRound],
  );
  // 「采纳」会把这组的条目转成剔除态,那一刻它就不再等 reviewer 表态,该走剔除组而不是继续占着这里。
  const wontFix = useMemo(
    () => filtered.filter((f) => isWontFixThisRound(f, currentRound) && f.triage !== 'dismiss'),
    [filtered, currentRound],
  );
  // reviewer 主动剔除的同理:结论已经下了,划着删除线待在严重度分组里只是占位。
  // 判定已修复的自动剔除除外 —— 那是 agent 的结论,自有一组。
  const droppedList = useMemo(
    () => filtered.filter((f) => f.triage === 'dismiss' && !isFixedResolved(f, currentRound)),
    [filtered, currentRound],
  );
  const shown = useMemo(
    () => filtered.filter((f) => !isSettled(f, currentRound) && f.triage !== 'dismiss'),
    [filtered, currentRound],
  );
  // findings 分组:按严重度(high▸low)或按文件;渲染统一走 groups 列表。
  // 文件不在本次 diff 内的 finding 在中栏统一堆在底部 off-diff 区,列表里也抽成末尾专组,
  // 免得点着点着 diff 在改动处与底部之间来回弹。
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
        header: <span className={`sev sev-${sev}`}>{SEV_LABEL[sev]}</span>,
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
          {/* 列表里已经有东西时(重跑必然如此,首轮也在第一条报出后如此),整屏空态的镜片画面
              没有位置可站,于是扫描期这一栏就只剩 tab 上一枚小转圈。压成一条同样的镜片横幅置顶,
              让「还在读、下面这些还不是结论」在本栏自成一句,不必抬头看进度条。 */}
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
              // 还没机审过:这一格将来会出 findings,所以开跑的按钮就放在这里 ——
              // 藏进顶栏或另开一张面板的话,人会盯着一栏空白等一件根本没开始的事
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
              // 扫描期零 finding 只是「还没报出来」,不能给干净通过的结论。这一屏空着最久,
              // 用启动浮层同一套镜片扫描画面把「还在读」画出来,而不是一行容易被当成结论的短提示。
              <div className="fscan">
                <LensScanArt className="fscan-art" lit={scanLit} />
                <div className="fscan-title">agent 通读改动中</div>
                <p className="fscan-sub">
                  发现即刻出现在此。不必等它跑完 —— 左侧 diff 全程可读,框选代码就能直接提问。
                </p>
                {/* 这一屏空着最久(实测首条 finding 中位 169s),把这块空白让给动作流:
                    第一条 finding 一出现本块即被 .fscan-strip 取代,所以它只服务于最难熬那几分钟。 */}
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
              // 扫描已结束且零 finding = 干净通过:给正向结论 + 覆盖度 + 手动新增引导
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
          {/* 作者已回应的默认展开:这组还等着 reviewer 决定接不接受作者的说法 */}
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

/**
 * 未机审范围的 Findings 空态:说清「现在有什么、跑了会得到什么」,并把开跑的按钮放在
 * findings 将来会出现的那一格。开跑后原地转阶段进度 —— 轮次一建立,scanbar 就接手了。
 */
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

/** 已经有结论(agent 判定或 reviewer 剔除)的一组 finding:折叠起来不占主列表,标题上带条数。空组不渲染。 */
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

const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/** 右栏 Findings tab 单行:锚点导航 + triage(剔除/恢复)+ 复审轮次标记。 */
function FindingRow({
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
  // 已修复组会同时装着历轮结案的条目,给它们把结案轮次点出来,免得看着像本轮刚判的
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
          title={f.category ? `${SEV_LABEL[f.severity]} · ${f.category}` : undefined}
        >
          {SEV_LABEL[f.severity]}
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
        {/* 自检裁决:与 InlineCard 同一枚徽标,右栏是逐条处置的主视图,不能只在 diff 里看得到 */}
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
      {/* 判据与徽标必须成对:只给结论不给依据,reviewer 无从核对,那枚徽标就成了要人盲信的断言。 */}
      {verdict && f.verdictNote && (
        <div className={`fr-note verdict ${verdict}`}>
          <span className="frn-lbl">判据</span>
          {f.verdictNote}
        </div>
      )}
      {/* 「✓ 已修复 · 自动剔除」标签已经说明了为何剔除;「采纳」则是把作者的说法原样抄成理由。
          后者只在上面那条复核结论**当前真的渲染着**时才算重复 —— 它随轮次消失,理由行得接着说下去。 */}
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
              {/* 已提交的 finding 内容锁定,但「作者已回应」仍需一个出口:剔除并留下作者的说法 */}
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
}
