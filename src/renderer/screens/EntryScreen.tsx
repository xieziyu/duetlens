import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AGENT_DEFAULT_MODEL_LABELS,
  AGENT_KINDS,
  AGENT_LABELS,
  defaultModelFor,
  INTENSITY_HINTS,
  INTENSITY_LABELS,
  REASONING_EFFORTS,
  REVIEW_INTENSITIES,
  type AgentKind,
  type AgentModelInfo,
  type ReasoningEffort,
  type ReviewIntensity,
  type SourceKind,
} from '@shared/domain';
import type { LiveCapacity, RecentReview, ReviewStartInput, ReviewStartStage } from '@shared/ipc';
import { agentUnavailableReason, type EnvironmentReport } from '@shared/environment';
import type { RepoInspection, RepoMode } from '@shared/source-discovery';
import { useSettings } from '../settings/SettingsProvider';
import { useTargetLabel } from './entry/base-model';
import { GitHubPanel } from './entry/GitHubPanel';
import { GhIcon, LocalBranchIcon } from './entry/icons';
import { RecentReviews } from './entry/RecentReviews';
import { RepoPanel, useRepoBranches } from './entry/RepoPanel';
import { StartOverlay } from './entry/StartOverlay';
import { LogoMark } from '../components/LogoMark';
import {
  CAPACITY_POLL_MS,
  CapacityNotice,
  isAtCapacity,
  isLiveSessionLimit,
  stripLimitCode,
} from '../components/CapacityNotice';
import { newStartId } from '../components/StartProgress';
import './EntryScreen.css';

/**
 * 入口只分两档:本地仓库这一档下按普通 git 分支还是 GitButler 虚拟分支审,
 * 由选定仓库后的探测结果(见 inspectRepo)决定,不再让用户先记住仓库此刻的状态。
 */
type EntryTab = 'github-pr' | 'repo';

type InspectionState = {
  path: string;
  revision: number;
  value: RepoInspection | null;
  error?: string;
};

const SOURCE_TABS: { value: EntryTab; label: string; icon: () => JSX.Element }[] = [
  { value: 'github-pr', label: 'GitHub PR', icon: GhIcon },
  { value: 'repo', label: '本地仓库', icon: LocalBranchIcon },
];

const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  minimal: 'minimal · 最快',
  low: 'low',
  medium: 'medium · 默认',
  high: 'high',
  xhigh: 'xhigh · 最深',
};


// 三来源分段选择器 + 各 panel + 附加上下文 + 最近的审核
export function EntryScreen({ onOpenReview }: { onOpenReview: (id: string) => void }) {
  const { settings, update, loaded } = useSettings();
  const [reviews, setReviews] = useState<RecentReview[]>([]);
  const [tab, setTab] = useState<EntryTab>('github-pr');

  // null 表示原 GitButler 分支已失效，须由用户重新选择。
  const [ref, setRef] = useState<string | null>('');
  const [repoPath, setRepoPath] = useState('');
  // null 等待重新确认显式基线，空串跟随默认基线。
  const [baseRef, setBaseRef] = useState<string | null>('');
  // github-pr 档:钉住的 commit sha(空 = 整个 PR)。与 baseRef 互斥,由 GitHubPanel 保证只有一个非空
  const [headRef, setHeadRef] = useState('');

  // 本地仓库档:探测结果定模式;forceLocal 是 workspace 仓库上「改按普通 git 分支审核」的手动覆盖
  const [inspectionState, setInspectionState] = useState<InspectionState | null>(null);
  const [inspectionRevision, setInspectionRevision] = useState(0);
  const [forceLocal, setForceLocal] = useState(false);
  const [recentRepos, setRecentRepos] = useState<string[]>([]);

  const requestedPath = repoPath.trim();
  const repoInspection = tab === 'repo' && inspectionState?.path === requestedPath ? inspectionState : null;
  const inspection = repoInspection?.value ?? null;
  const checkoutPath = inspection?.repoPath ?? requestedPath;
  const inspecting = tab === 'repo' && !!requestedPath && repoInspection?.revision !== inspectionRevision;
  const inspectionError = inspecting ? undefined : repoInspection?.error;
  const refreshInspection = useCallback(() => setInspectionRevision((revision) => revision + 1), []);

  // 审核配置
  const [agent, setAgent] = useState<AgentKind>('codex');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState<ReasoningEffort>('medium');
  const [intensity, setIntensity] = useState<ReviewIntensity>('standard');
  const [context, setContext] = useState('');
  const [ctxOpen, setCtxOpen] = useState(false);
  // 按 agent 缓存:来回切换不必每次重新拉起子进程去问
  const [modelsByAgent, setModelsByAgent] = useState<Partial<Record<AgentKind, AgentModelInfo[]>>>({});
  const models = modelsByAgent[agent] ?? null;

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 启动等待浮层:阶段由后端事件推进,失败时原地转错误态(不回落到卡片内的行内报错)
  const [overlay, setOverlay] = useState(false);
  const [startStage, setStartStage] = useState<ReviewStartStage | null>(null);
  const [startFailed, setStartFailed] = useState<string | null>(null);
  const startIdRef = useRef<string | null>(null);
  const shownAt = useRef(0);
  // github 面板上报的「PR 已成功解析且 gh 已登录」;作为该来源可发起的门控
  // GitHubPanel 解析出的**完整** PR 引用(owner/repo#n);空串 = 还不能发起。
  // 存引用而不是一个 bool:发起时必须用它,不能用输入框里的原文 —— 见 startRef。
  const [ghResolvedRef, setGhResolvedRef] = useState('');
  // 活跃会话并发容量:满载(全在跑)时不让发起,并列出在跑的那几条
  const [capacity, setCapacity] = useState<LiveCapacity | null>(null);

  const refreshRecent = () => window.duetlens.review.listRecent().then(setReviews);
  // 回传拿到的快照(拉不到给 null):满载拦截要凭它决定是交给面板还是退回报错,不能只更新 state
  const refreshCapacity = useCallback(
    (): Promise<LiveCapacity | null> =>
      window.duetlens.review
        .capacity()
        .then((c) => {
          setCapacity(c);
          return c;
        })
        .catch(() => null),
    [],
  );
  useEffect(() => {
    void refreshRecent();
    void refreshCapacity();
    window.duetlens.source.listRepoPaths().then(setRecentRepos).catch(() => setRecentRepos([]));
  }, [refreshCapacity]);

  // 两家的模型一进屏就都拉:pi 有没有配好凭证只有它的模型列表答得上,下拉框要据此决定显示谁
  const [env, setEnv] = useState<EnvironmentReport | null>(null);
  useEffect(() => {
    let alive = true;
    window.duetlens
      .checkEnvironment({ deep: false })
      .then((r) => alive && setEnv(r))
      .catch(() => undefined);
    for (const k of AGENT_KINDS) {
      const settle = (list: AgentModelInfo[]) => {
        if (alive) setModelsByAgent((m) => ({ ...m, [k]: list }));
      };
      window.duetlens.agent.listModels(k).then(settle).catch(() => settle([]));
    }
    return () => {
      alive = false;
    };
  }, []);

  // 用不了的 agent 直接不列。还没查清时只列当前这一项,免得先全列出来、再闪掉一个
  const agentOptions = useMemo(() => {
    if (!env) return [agent];
    const ok = AGENT_KINDS.filter((k) => agentUnavailableReason(env, k, modelsByAgent.pi) === null);
    return ok.length > 0 ? ok : [agent];
  }, [env, modelsByAgent.pi, agent]);

  // 会话跑完不会有事件通知入口(那是 review 屏的事),故停留期间自己轮询一次容量。
  useEffect(() => {
    const t = window.setInterval(() => void refreshCapacity(), CAPACITY_POLL_MS);
    return () => window.clearInterval(t);
  }, [refreshCapacity]);

  // 阶段推进只认当前这次发起的 startId,重试后旧的一路事件不会再往浮层里灌
  useEffect(
    () =>
      window.duetlens.review.onStartProgress((p) => {
        if (p.startId === startIdRef.current) setStartStage(p.stage);
      }),
    [],
  );

  // settings 落地后预填默认来源/仓库/模型/effort 一次(不覆盖用户随后编辑)
  const prefilled = useRef(false);
  useEffect(() => {
    if (loaded && !prefilled.current) {
      prefilled.current = true;
      const repoTab = settings.defaultSource !== 'github-pr';
      setTab(repoTab ? 'repo' : 'github-pr');
      if (repoTab) setRepoPath(settings.lastRepoPath);
      setAgent(settings.defaultAgent);
      setModel(defaultModelFor(settings, settings.defaultAgent));
      setEffort(settings.defaultEffort);
      setIntensity(settings.defaultIntensity);
    }
  }, [loaded, settings, settings.defaultSource, settings.lastRepoPath, settings.defaultModel, settings.defaultEffort, settings.defaultIntensity]);

  // 换 agent 就换模型:两家的模型名互不通用,沿用上一家的选择只会得到一个对方不认的名字
  const onSwitchAgent = (next: AgentKind) => {
    if (next === agent) return;
    setAgent(next);
    setModel(defaultModelFor(settings, next));
  };

  // 记住的默认 agent 在这台机器上用不了(没装、没配凭证)时换成用得了的那家,
  // 否则只装了 pi 的人第一次发起就会撞上 codex。只改表单,不回写设置:装上之后默认值还该是原来那个
  useEffect(() => {
    if (!agentOptions.includes(agent)) onSwitchAgent(agentOptions[0]);
    // onSwitchAgent 每次 render 重建,不放进依赖:放了这条 effect 就每帧都跑
  }, [agentOptions, agent]);

  // 切来源时重置该来源无关的选择(仓库路径可跨来源沿用,便于两档指同一仓库)
  const onSwitchTab = (next: EntryTab) => {
    if (next === tab) return;
    setTab(next);
    setRef('');
    // base 是「相对哪条 ref 审」,换来源后原来那条多半在新来源里根本不存在;
    // 不清的话它会一路带到发起,把一个 PR 拿去和上一个仓库的分支比。
    setBaseRef('');
    setHeadRef('');
    setError(null);
    setInspectionState(null);
    if (next === 'repo' && !requestedPath) setRepoPath(settings.lastRepoPath);
  };

  // 换仓库即换审核对象:已选分支、base、模式覆盖都不该跟着走
  const pickRepo = (dir: string) => {
    if (dir === repoPath || dir === checkoutPath) return;
    setRepoPath(dir);
    setInspectionState(null);
    setRef('');
    setBaseRef('');
    setForceLocal(false);
  };

  const pickDir = async () => {
    const dir = await window.duetlens.dialog.pickDirectory();
    if (dir) pickRepo(dir);
  };

  useEffect(() => {
    if (tab !== 'repo' || !requestedPath || repoInspection?.revision === inspectionRevision) return;
    let alive = true;
    window.duetlens.source
      .inspectRepo(requestedPath)
      .then((r) => {
        if (!alive) return;
        if (repoInspection?.value?.mode === 'gitbutler' && (r.mode !== 'gitbutler' || !r.gitbutler)) {
          throw new Error(r.isGit ? 'GitButler workspace 暂不可用' : '仓库目录不可用');
        }
        setInspectionState({ path: r.repoPath, revision: inspectionRevision, value: r });
        if (r.repoPath !== requestedPath) setRepoPath(r.repoPath);
      })
      .catch((e: Error) => {
        if (!alive) return;
        setInspectionState((previous) => ({
          path: requestedPath,
          revision: inspectionRevision,
          value: previous?.path === requestedPath ? previous.value : null,
          error: e.message ?? String(e),
        }));
      });
    return () => {
      alive = false;
    };
  }, [tab, requestedPath, inspectionRevision, repoInspection]);

  const repoMode: RepoMode = forceLocal ? 'local' : inspection?.mode ?? 'local';
  const source: SourceKind =
    tab === 'github-pr' ? 'github-pr' : repoMode === 'gitbutler' ? 'gitbutler-vbranch' : 'local-branch';
  const reviewRepoPath = repoMode === 'gitbutler' ? inspection?.gitbutler?.repoPath ?? '' : checkoutPath;
  const repoBranches = useRepoBranches({
    checkoutPath,
    inspection,
    inspecting: inspecting || (repoMode === 'gitbutler' && !!inspectionError),
    mode: repoMode,
    selected: ref,
    setSelected: setRef,
    baseRef,
    setBaseRef,
  });

  // **发起用已解析出的引用,不用输入框原文**。原文允许只写 `#123`,后端会拿 repoPath 再推一次
  // owner/repo —— 于是「屏上显示 A#123、审的却是 B#123」只需要中途换一次本地路径就能发生
  // (换路径不改查询串,旧 preview 不作废,发起门槛也一直开着)。
  // 身份在解析那一刻就钉死,展示与提交同源,这条缝就不存在了。
  const startRef = tab === 'github-pr' ? ghResolvedRef : repoBranches.current?.name ?? '';
  const target = useTargetLabel(source, startRef, tab === 'github-pr' ? headRef : '');
  const atCapacity = isAtCapacity(capacity);
  const canStart =
    !busy && !atCapacity && !!startRef && (tab === 'github-pr' || (
      !repoBranches.pending && !repoBranches.baseUnavailable && !!reviewRepoPath
    ));

  const start = async () => {
    if (!canStart) return;
    const startId = newStartId();
    startIdRef.current = startId;
    setBusy(true);
    setError(null);
    setStartFailed(null);
    setStartStage('resolve');
    const trimmedModel = model.trim();
    const input: ReviewStartInput = {
      source,
      ref: startRef,
      repoPath: reviewRepoPath || undefined,
      baseRef: (tab === 'github-pr' ? baseRef?.trim() : repoBranches.selectedBase) || undefined,
      headRef: headRef.trim() || undefined,
      agent,
      model: trimmedModel || undefined,
      reasoningEffort: effort,
      intensity,
      context: context.trim() || undefined,
      startId,
    };
    update({
      defaultAgent: agent,
      ...(agent === 'pi' ? { piDefaultModel: trimmedModel } : { defaultModel: trimmedModel }),
      defaultEffort: effort,
      defaultIntensity: intensity,
      ...(tab === 'repo' ? { lastRepoPath: checkoutPath } : {}),
    });
    // 只有慢启动才升浮层:本地分支常几百毫秒就回来,闪一下比不闪更吵
    const rise = window.setTimeout(() => {
      shownAt.current = performance.now();
      setOverlay(true);
    }, START_OVERLAY_DELAY);
    try {
      const review = await window.duetlens.review.start(input);
      window.clearTimeout(rise);
      await settleOverlay(shownAt.current);
      onOpenReview(review.id);
    } catch (e) {
      window.clearTimeout(rise);
      const message = (e as Error).message ?? String(e);
      // 满载是可预期的拦截、不是故障:刷新容量让拦截面板接手,别把一串英文 code 甩给用户。
      // 但只有**确实刷出了满载快照**才交给面板 —— 容量接口本身失败(或此刻已被腾空)时面板
      // 根本不出现,那就退回普通报错,否则用户每点一次都只看见界面纹丝不动、真实原因还全丢了。
      const atLimit = isLiveSessionLimit(message);
      if (atLimit && isAtCapacity(await refreshCapacity())) {
        setOverlay(false);
        setStartStage(null);
        shownAt.current = 0;
        setBusy(false);
        return;
      }
      const shown = atLimit ? stripLimitCode(message) : message;
      // 浮层已经挡住界面,就地转错误态;还没升起来的快速失败仍走卡片内行内报错
      if (shownAt.current) setStartFailed(shown);
      else setError(shown);
      setBusy(false);
    }
  };

  // 返回修改:收浮层、把失败原因留在卡片里,选项与已填内容原样保留
  const dismissOverlay = () => {
    startIdRef.current = null;
    shownAt.current = 0;
    setOverlay(false);
    setStartStage(null);
    if (startFailed) setError(startFailed);
    setStartFailed(null);
  };

  return (
    <div className="entry-wrap">
      <div className="entry-hero">
        <LogoMark size={64} className="entry-mark" />
        <div className="entry-logo mono">
          duet<i>lens</i>
          <span className="wordmark-cursor">_</span>
        </div>
        <div className="entry-tag">
          和 <span className="a">agent</span> 看透每一处改动
        </div>
      </div>

      <div className="entry-card">
        <div className="card-top">
          <div>
            <h2>发起一次审核</h2>
            <div className="sub">选择来源 · Duetlens 会拉取 diff 并启动 agent 会话做首轮机审</div>
          </div>
          <div className="srcseg">
            {SOURCE_TABS.map((t) => (
              <button
                key={t.value}
                type="button"
                className={t.value === tab ? 'on' : ''}
                onClick={() => onSwitchTab(t.value)}
              >
                <t.icon />
                {t.label}
              </button>
            ))}
          </div>
        </div>

        {tab === 'github-pr' ? (
          <GitHubPanel
            prRef={ref ?? ''}
            setPrRef={setRef}
            repoPath={repoPath}
            setRepoPath={setRepoPath}
            baseRef={baseRef ?? ''}
            setBaseRef={setBaseRef}
            headRef={headRef}
            setHeadRef={setHeadRef}
            pickDir={pickDir}
            busy={busy}
            onResolved={setGhResolvedRef}
          />
        ) : (
          <RepoPanel
            source={source}
            checkoutPath={checkoutPath}
            reviewRepoPath={reviewRepoPath}
            pickDir={pickDir}
            pickRepo={pickRepo}
            recentRepos={recentRepos}
            inspection={inspection}
            inspecting={inspecting}
            inspectionError={inspectionError}
            refreshInspection={refreshInspection}
            mode={repoMode}
            forceLocal={forceLocal}
            setForceLocal={(force) => {
              setForceLocal(force);
              setRef('');
              setBaseRef('');
            }}
            selected={ref ?? ''}
            setBaseRef={setBaseRef}
            branches={repoBranches}
          />
        )}

        <div className="cardfoot">
          <button
            type="button"
            className={ctxOpen ? 'ctxtoggle open' : 'ctxtoggle'}
            onClick={() => setCtxOpen((o) => !o)}
          >
            <span className="ci">✎</span>
            <span className="cl">
              给 agent 附加上下文 <span className="ctx-opt">可选</span>
            </span>
            <span className="chev">▸</span>
          </button>
          {ctxOpen && (
            <div className="ctxbox">
              <textarea
                value={context}
                onChange={(e) => setContext(e.target.value)}
                placeholder={
                  '首轮机审前一并发给 agent,可留空。例如:\n· 重点关注并发安全与错误处理\n· 忽略 generated/ 下的文件'
                }
              />
              <div className="ctxhint mono">随首轮机审注入,agent 全程可见 · 不改变 read-only sandbox</div>
            </div>
          )}

          <div className="int-row">
            <span className="int-label">审核强度</span>
            <div className="int-seg">
              {REVIEW_INTENSITIES.map((v) => (
                <button
                  key={v}
                  type="button"
                  className={v === intensity ? 'on' : ''}
                  onClick={() => setIntensity(v)}
                >
                  {INTENSITY_LABELS[v]}
                </button>
              ))}
            </div>
            <span className="int-hint">{INTENSITY_HINTS[intensity]}</span>
          </div>

          <div className="cfg-row">
            <label className="cfg-field">
              <span>agent</span>
              <select
                className="mono"
                value={agent}
                onChange={(e) => onSwitchAgent(e.target.value as AgentKind)}
              >
                {agentOptions.map((k) => (
                  <option key={k} value={k}>
                    {AGENT_LABELS[k]}
                  </option>
                ))}
              </select>
            </label>
            <label className="cfg-field">
              <span>模型</span>
              {models && models.length > 0 ? (
                <select className="mono" value={model} onChange={(e) => setModel(e.target.value)}>
                  <option value="">{AGENT_DEFAULT_MODEL_LABELS[agent]}</option>
                  {model && !models.some((m) => m.model === model) && (
                    <option value={model}>{model}(自定义)</option>
                  )}
                  {models.map((m) => (
                    <option key={m.id} value={m.model} title={m.description}>
                      {m.displayName}
                      {m.isDefault ? ' · 默认' : ''}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  className="mono"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder={
                    models === null
                      ? '加载模型…'
                      : `${AGENT_LABELS[agent]} 模型(留空=${AGENT_DEFAULT_MODEL_LABELS[agent]})`
                  }
                />
              )}
            </label>
            <label className="cfg-field">
              <span>effort</span>
              <select
                className="mono"
                value={effort}
                onChange={(e) => setEffort(e.target.value as ReasoningEffort)}
              >
                {REASONING_EFFORTS.map((v) => (
                  <option key={v} value={v}>
                    {EFFORT_LABELS[v]}
                  </option>
                ))}
              </select>
            </label>
            <label className="cfg-notify" title="扫描完成 / 追问回复时,窗口未聚焦弹系统通知,聚焦弹应用内提示">
              <input
                type="checkbox"
                checked={settings.notifyOnComplete}
                onChange={(e) => update({ notifyOnComplete: e.target.checked })}
              />
              完成时通知
            </label>
          </div>

          {error && <p className="start-error">{error}</p>}
          {atCapacity && (
            <CapacityNotice capacity={capacity!} onOpen={onOpenReview} onRefresh={refreshCapacity} />
          )}

          <div className="footcta">
            <span className="target">
              {target ? (
                <>
                  将审核 <b>{target}</b>
                </>
              ) : (
                <span className="target-empty">选择上方的来源目标</span>
              )}
            </span>
            <button type="button" className="gobtn" onClick={start} disabled={!canStart}>
              {busy ? '启动中…' : '开始审核'}
              <span className="arw">→</span>
            </button>
          </div>
        </div>
      </div>

      <RecentReviews reviews={reviews} onOpen={onOpenReview} />

      {overlay && (
        <StartOverlay
          stage={startStage ?? 'resolve'}
          target={target || startRef}
          error={startFailed}
          onRetry={() => void start()}
          onBack={dismissOverlay}
        />
      )}
    </div>
  );
}

/** 浮层升起前的静默期:比这更快返回的启动不该看见浮层一闪。 */
const START_OVERLAY_DELAY = 240;
/** 浮层已经露面时的最短停留,免得刚看清就被换屏。 */
const START_OVERLAY_MIN = 520;

function settleOverlay(shownAt: number): Promise<void> {
  if (!shownAt) return Promise.resolve();
  const rest = START_OVERLAY_MIN - (performance.now() - shownAt);
  return rest > 0 ? new Promise((r) => window.setTimeout(r, rest)) : Promise.resolve();
}
