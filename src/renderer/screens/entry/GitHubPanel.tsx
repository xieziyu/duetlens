import { useEffect, useMemo, useRef, useState } from 'react';
import { PR_COMMITS_CAP, type PrPreview, type PrSummary } from '@shared/source-discovery';
import { BaseProbeRow, BaseRow, BaseSection, StackLadder, useDiffStat, type BaseOption } from './BasePicker';
import { Busy } from './Busy';
import { CommitBaseNote, CommitScopeError, CommitScopeRow, CommitTruncNote } from './CommitScopeRow';
import {
  COMMITS_PROBING,
  ladderLabel,
  prBaseOptions,
  prLadderNodes,
  PROBING,
  type ChainState,
  type CommitsState,
} from './base-model';
import { GhIcon } from './icons';

// ---------- GitHub PR panel ----------
export function GitHubPanel({
  prRef,
  setPrRef,
  repoPath,
  setRepoPath,
  baseRef,
  setBaseRef,
  headRef,
  setHeadRef,
  pickDir,
  busy,
  onResolved,
}: {
  prRef: string;
  setPrRef: (v: string) => void;
  repoPath: string;
  setRepoPath: (v: string) => void;
  baseRef: string;
  setBaseRef: (v: string) => void;
  /** 钉住的 commit sha;空 = 整个 PR */
  headRef: string;
  setHeadRef: (v: string) => void;
  pickDir: () => void;
  busy: boolean;
  /** 报上去的是解析出的完整引用(owner/repo#n);空串 = 还不能发起 */
  onResolved: (resolvedRef: string) => void;
}) {
  const [ghAuth, setGhAuth] = useState<boolean | null>(null);
  const [preview, setPreview] = useState<PrPreview | null>(null);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [remoteNwo, setRemoteNwo] = useState<string | null>(null);
  const [openPrs, setOpenPrs] = useState<PrSummary[] | null>(null);
  // 反推本地 clone:粘贴 PR 后自动填 repoPath;记住是否为自动匹配、以及已为哪个 nwo 试过(避免重复反推)
  const [inferred, setInferred] = useState(false);
  const [inferring, setInferring] = useState(false);
  const triedInferFor = useRef<string | null>(null);
  // 上一次真正发起解析的查询串:只有它变了才作废旧预览(改本地路径会重解析,但目标 PR 没变)
  const lastQuery = useRef('');
  // open PR 列表默认折叠:已贴 PR 链接时目标已确定,展开会把开始按钮挤出视野
  const [browseOpen, setBrowseOpen] = useState(false);
  // 祖先 PR 链(stacked PR 的形状);连同它是为哪个 PR 拉的一起存,换 PR 后旧链立即作废
  const [chain, setChain] = useState<{ key: string; value: ChainState } | null>(null);
  // 摸链失败后重来一次的闸;链是纯读取,重试无副作用
  const [chainTry, setChainTry] = useState(0);
  // PR 内的 commit 列表;同祖先链一样连同「是为哪个 PR 拉的」一起存,换 PR 后旧列表立即作废
  const [commits, setCommits] = useState<{ key: string; value: CommitsState } | null>(null);
  // 拉取失败后重来一次的闸;列举是纯读取,重试无副作用(同 chainTry)
  const [commitsTry, setCommitsTry] = useState(0);

  const recheckAuth = () => {
    setGhAuth(null);
    window.duetlens.source.checkGhAuth().then(setGhAuth).catch(() => setGhAuth(false));
  };
  useEffect(recheckAuth, []);

  // PR 引用防抖解析预览。
  // **输入一变,上一份解析结果立即作废**:留着它,`ghReady` 会一直是 true,防抖那 450ms 里点
  // 「开始审核」发起的是新 ref、界面与祖先链讲的却还是上一个 PR。
  // 请求发出后 cleanup 只清得掉定时器,故另立 alive 闸 —— 否则先发的那次晚回来会盖掉后发的结果。
  useEffect(() => {
    const q = prRef.trim();
    if (lastQuery.current !== q) {
      lastQuery.current = q;
      setPreview(null);
      setPreviewErr(null);
    }
    if (!q) {
      setPreviewing(false);
      return;
    }
    let alive = true;
    setPreviewing(true);
    const t = setTimeout(() => {
      window.duetlens.source
        .previewPr(q, repoPath.trim() || undefined)
        .then((p) => {
          if (!alive) return;
          setPreview(p);
          setPreviewErr(null);
        })
        .catch((e: Error) => {
          if (!alive) return;
          setPreview(null);
          setPreviewErr(e.message ?? String(e));
        })
        .finally(() => alive && setPreviewing(false));
    }, 450);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [prRef, repoPath]);

  // 当前已解析出的目标 PR;祖先链、base、改动面计量、以及**真正发起时用的引用**都以它为准
  const prKey = preview ? `${preview.nwo}#${preview.number}` : '';

  // 可发起门控:gh 已登录 + PR 已成功解析(解析中/失败/未填均不可)。
  // 报上去的是 prKey 而不是一个 bool —— 父层拿它当发起引用,身份就钉在解析那一刻,
  // 不会再被后端按 repoPath 重推一次。
  useEffect(() => {
    onResolved(ghAuth === true && !previewErr ? prKey : '');
  }, [ghAuth, prKey, previewErr, onResolved]);
  useEffect(() => () => onResolved(''), [onResolved]);

  // 解析出 PR 后摸一次祖先链:stacked 时它就是 base 候选,非 stacked 时只有一环(= PR 自己的 base)。
  // **每层一次 gh 调用,现实里要几秒** —— 这段的可见反馈见 BaseProbeRow。
  //
  // **只认 prKey,不吃 preview 与 repoPath**:链只取决于是哪个 PR。prKey 自带 owner/repo,
  // 所以 prBaseChain 那个 repoPath 兜底参数在这条路径上永远用不上;而改本地路径会重跑
  // previewPr、换出一个新的 preview 对象,把这两样留在依赖里就会为同一个 PR 反复重摸 ——
  // 白烧几次 gh 是小事,要命的是重摸期间候选表是空的:选择器与宽范围警告双双消失,
  // 用户手上那条 base 却还在生效,于是可以发起一次自己看不见的宽审核。
  useEffect(() => {
    if (!prKey) {
      setChain(null);
      return;
    }
    let alive = true;
    setChain(null);
    window.duetlens.source
      .prBaseChain(prKey)
      .then((v) => alive && setChain({ key: prKey, value: { state: 'value', value: v } }))
      .catch(
        (e: Error) =>
          alive && setChain({ key: prKey, value: { state: 'error', message: e.message ?? String(e) } }),
      );
    return () => {
      alive = false;
    };
  }, [prKey, chainTry]);

  // 探测中与探测失败必须可分:都落回「没有候选」的话,一次拉不动的链会静悄悄地
  // 表现成「这个 PR 不是 stacked」,而用户本可以重贴一次或去查 gh。
  const chainState: ChainState = chain?.key === prKey ? chain.value : PROBING;
  const ancestors = chainState.state === 'value' ? chainState.value : [];
  const baseOptions = useMemo<BaseOption[]>(
    () => prBaseOptions(ancestors, preview?.number ?? 0),
    [ancestors, preview],
  );
  // **base 属于某一个具体的 PR,目标一变就清** —— 不能改判成「不在候选里才清」:
  // 祖先链是异步的,在它到手前(或它压根拉失败时)候选是空的,那种判法一条都清不掉,
  // 旧 base 会跟着新 PR 一路发起。清空即回到「跟随该 PR 自己的 base」,是安全的那一侧。
  // 手上这条 baseRef 是为哪个 prKey 选的。只在选择事件里写(不在 render 期写),故 render 期读安全。
  const baseOwner = useRef('');
  const headOwner = useRef('');
  const lastPrKey = useRef(prKey);
  useEffect(() => {
    if (lastPrKey.current === prKey) return;
    lastPrKey.current = prKey;
    baseOwner.current = '';
    headOwner.current = '';
    setBaseRef('');
    // 钉住的 commit 更是「某一个 PR 的属性」:sha 换个 PR 根本不存在,留着会让新 PR
    // 一发起就报「不在这个 PR 里」;更坏的是同一条 sha 恰好在两个 PR 里都在(cherry-pick /
    // 换基重开),那就悄悄审了另一段。清空即回到「整个 PR」,是安全的那一侧。
    setHeadRef('');
  }, [prKey, setBaseRef, setHeadRef]);

  // 解析出 PR 后拉一次 commit 列表(范围选择器的候选)。
  // **失败不能咽成空数组** —— 空列表在界面上与「这个 PR 没有提交」长得一模一样,
  // 于是一次限流/断网会被读成事实,用户既不知道该重试,也不知道 commit 粒度这档暂时用不了。
  useEffect(() => {
    if (!prKey) {
      setCommits(null);
      return;
    }
    let alive = true;
    setCommits(null);
    window.duetlens.source
      .listPrCommits(prKey)
      .then((v) => alive && setCommits({ key: prKey, value: { state: 'value', value: v } }))
      .catch(
        (e: Error) =>
          alive && setCommits({ key: prKey, value: { state: 'error', message: e.message ?? String(e) } }),
      );
    return () => {
      alive = false;
    };
  }, [prKey, commitsTry]);

  // 换 PR 的那一帧 commits 还挂着上一个 PR 的结果,按 key 判即作废(同 chainState)
  const commitsState: CommitsState = commits?.key === prKey ? commits.value : COMMITS_PROBING;
  const prCommits = commitsState.state === 'value' ? commitsState.value : null;

  // 列表落定后校验手上这条 sha:不在这个 PR 里(拉失败 / force-push 挤掉)就退回「整个 PR」。
  // 与 base 同理不能连在途一起判 —— 那会把用户刚选好的 commit 白白吞掉。
  useEffect(() => {
    if (!prCommits || !headRef) return;
    if (prCommits.some((c) => c.oid === headRef)) return;
    headOwner.current = '';
    setHeadRef('');
  }, [prCommits, headRef, setHeadRef]);

  // 链一落定就用它校验手上这条 base:候选里没有它(探测失败 / 链变短了)就清掉。
  // **不能连 probing 一起判** —— 那会让每次改本地路径都白白吞掉用户选好的 base;
  // 而落定后候选是空的,界面上已经既不显示这条 base、也不出宽范围警告了,
  // 再拿它发起就是「说的和做的不一样」(错误行写的是「先按该 PR 自己的 base 审」)。
  useEffect(() => {
    if (chainState.state === 'probing' || !baseRef) return;
    if (baseOptions.some((o) => o.ref === baseRef)) return;
    baseOwner.current = '';
    setBaseRef('');
  }, [chainState.state, baseOptions, baseRef, setBaseRef]);

  const prLadder = prLadderNodes(ancestors, preview?.number ?? 0);
  const prBaseIndex = Math.max(0, prLadder.indexOf(ladderLabel(ancestors, baseRef || ancestors[0]?.ref)));
  // **不等祖先链**:默认档的计量与链无关(PR 自己的 base 就是默认档),而链要串几次 gh。
  // 串着发会让「链回来」和「数回来」排成两段等待;并行发出后,链一到手数往往已经在了。
  // 代价是非 stacked PR 也会白算一次 —— github source 不落地(prepare + getDiff 两次 gh、无 clone),
  // 换掉一整段可见的空白等待值这个价。
  // 目标刚换、旧 base 还没清掉的那一帧,别拿上一个 PR 的 base 去问新 PR 的 compare:
  // 清理走 effect(commit 后才生效),而计量的 effect 就在同一轮 flush 里、闭包里捏的还是旧值,
  // 请求发出去就撤不回来了。**只能在 render 期派生**。
  // 判据是「这条 base 是为哪个 PR 选的」,不是「它在不在新 PR 的候选表里」——
  // 两个 PR 的候选里撞上同名 ref 是常事(stack 换条线重开就会),按候选表判会把旧 base 放过去。
  const statHead = headOwner.current === prKey ? headRef : '';
  // 钉住 commit 时 base 不参与定位(后端同样 head 优先),计量也必须按同一口径问,
  // 否则屏上这个数说的是另一份改动面。
  const statBase = !statHead && baseOwner.current === prKey ? baseRef : '';
  const stat = useDiffStat({
    source: 'github-pr',
    ref: prKey,
    repoPath: repoPath.trim(),
    baseRef: statBase,
    headRef: statHead,
    enabled: !!preview,
  });

  // 指定本地仓库后:取 remote 归属(用于匹配校验 + 作为 open PR 列表的来源)
  useEffect(() => {
    const p = repoPath.trim();
    setOpenPrs(null);
    setBrowseOpen(false);
    if (!p) {
      setRemoteNwo(null);
      return;
    }
    let alive = true;
    window.duetlens.source.getRepoRemote(p).then((info) => {
      if (alive) setRemoteNwo(info.nwo);
    });
    return () => {
      alive = false;
    };
  }, [repoPath]);

  // 展开时才拉列表:折叠状态不该为看不见的内容打 gh
  useEffect(() => {
    const p = repoPath.trim();
    if (!browseOpen || !remoteNwo || openPrs !== null) return;
    let alive = true;
    window.duetlens.source
      .listOpenPrs({ repoPath: p })
      .then((prs) => alive && setOpenPrs(prs))
      .catch(() => alive && setOpenPrs([]));
    return () => {
      alive = false;
    };
  }, [browseOpen, remoteNwo, openPrs, repoPath]);

  // PR 解析成功且用户未填本地路径时,自动反推本机 clone 并预填(每个 nwo 只试一次,尊重手动输入)
  useEffect(() => {
    if (!preview || repoPath.trim() || triedInferFor.current === preview.nwo) return;
    triedInferFor.current = preview.nwo;
    let alive = true;
    setInferring(true);
    window.duetlens.source
      .inferLocalRepo(preview.nwo)
      .then((p) => {
        if (alive && p) {
          setRepoPath(p);
          setInferred(true);
        }
      })
      .catch(() => {})
      .finally(() => alive && setInferring(false));
    return () => {
      alive = false;
    };
  }, [preview, repoPath, setRepoPath]);

  // 手动改动路径即视为用户接管,撤下「自动匹配」标记
  const onPathChange = (v: string) => {
    setRepoPath(v);
    setInferred(false);
  };

  if (ghAuth === false) {
    return (
      <div className="src-panel">
        <div className="gh-auth">
          <div className="ga-head">
            <span className="ga-ic">⚠</span> <b>未检测到 GitHub CLI 登录</b>
          </div>
          <div className="ga-body">
            Duetlens 通过 <code>gh</code> CLI 拉取 PR diff、并在提交时回写 review。请先在终端登录:
          </div>
          <div className="ga-cmd mono">$ gh auth login</div>
          <div className="ga-actions">
            <button type="button" className="ga-retry" onClick={recheckAuth}>
              已登录,重试
            </button>
          </div>
          <div className="ga-alt">◇ 本地分支 / GitButler 来源无需 gh,可直接开始。</div>
        </div>
      </div>
    );
  }

  const mismatch = preview && remoteNwo && remoteNwo !== preview.nwo;


  return (
    <div className="src-panel">
      <div className={previewErr ? 'ghfield err' : 'ghfield'}>
        <span className="gh">
          <GhIcon />
        </span>
        <input
          value={prRef}
          spellCheck={false}
          onChange={(e) => setPrRef(e.target.value)}
          placeholder="粘贴 PR 链接 · 或 owner/repo#123"
        />
        {previewing && <Busy>解析 PR…</Busy>}
      </div>

      {preview && (
        <div className="pr-resolved ok derived">
          <span className="ok">✓</span>
          <div className="info">
            <div className="l1">
              <span className="num mono">#{preview.number}</span> <span className="ttl">{preview.title}</span>
            </div>
            <div className="l2 mono">
              <span>@{preview.author}</span>
              <span>
                <span className="a">+{preview.additions}</span> <span className="d">−{preview.deletions}</span> ·{' '}
                {preview.changedFiles} files
              </span>
              <span className="base">← {preview.baseRef}</span>
            </div>
          </div>
        </div>
      )}
      {previewErr && (
        <div className="pr-resolved err derived">
          <span className="ok err">!</span>
          <div className="info">
            <div className="l1">
              <span className="ttl">无法解析这个 PR</span>
            </div>
            <div className="l2">
              <span className="emsg">{previewErr}</span> 确认链接,或用 <code className="mono">owner/repo#123</code> 格式重试。
            </div>
          </div>
        </div>
      )}

      {/* 审核范围:整个 PR(默认)/ PR 里的某一个 commit。摆在 base 区之前 ——
          选了单个 commit,下面那一整区就没有意义了(基线只能是它的父提交)。 */}
      {preview && (
        <BaseSection tucked>
          <CommitScopeRow
            commits={prCommits ?? []}
            value={headRef}
            loading={commitsState.state === 'probing'}
            onChange={(oid) => {
              headOwner.current = prKey;
              setHeadRef(oid);
              // 两者互斥:钉了 commit 就把 base 收回默认,免得留一条看不见却还在的选择
              if (oid) {
                baseOwner.current = '';
                setBaseRef('');
              }
            }}
            stat={stat}
          />
          {prCommits && prCommits.length >= PR_COMMITS_CAP && <CommitTruncNote />}
          {commitsState.state === 'error' && (
            <CommitScopeError
              message={commitsState.message}
              onRetry={() => setCommitsTry((n) => n + 1)}
            />
          )}
        </BaseSection>
      )}

      {/* 钉住 commit 后整个 base 区让位给一句只读说明 */}
      {preview && headRef && (
        <BaseSection tucked>
          <CommitBaseNote />
        </BaseSection>
      )}

      {/* 摸链期间就把这一区摆出来:摸出多个候选就原地换成选择器(两者等高,不推屏);
          非 stacked 则收起 —— 那时 PR 卡片的「← base」已经把话说全了。
          **收起要过渡,不能直接撤**:多数 PR 走的正是这一支,硬撤会让下面凭空上跳一行。 */}
      {preview && !headRef && !(chainState.state === 'value' && baseOptions.length > 1) && (
        <BaseSection tucked collapsed={chainState.state === 'value'}>
          <BaseProbeRow
            error={chainState.state === 'error' ? chainState.message : undefined}
            onRetry={() => setChainTry((n) => n + 1)}
          />
        </BaseSection>
      )}
      {!headRef && baseOptions.length > 1 && (
        <BaseSection tucked>
          <BaseRow
            options={baseOptions}
            value={baseRef}
            onChange={(ref) => {
              baseOwner.current = prKey;
              setBaseRef(ref);
            }}
            stat={stat}
          />
          <StackLadder nodes={prLadder} baseIndex={prBaseIndex} />
          {baseRef && (
            <div className="scopewarn derived">
              <span className="si">◇</span>
              <div>
                本次会连下面几个 PR 的改动一起审。那些行不在 <code className="mono">#{preview!.number}</code>{' '}
                自己的 diff 里,锚在那儿的 finding 提交时会被 GitHub 拒收 ——
                提交屏会把它们单列出来,可并入摘要评论或导出。
              </div>
            </div>
          )}
        </BaseSection>
      )}

      <label className={mismatch ? 'pathfield warn' : 'pathfield'}>
        <span className="pf-ic">⌂</span>
        <input
          value={repoPath}
          spellCheck={false}
          onChange={(e) => onPathChange(e.target.value)}
          placeholder="本地仓库路径(可选)· 让 agent 读全量代码,留空则临时 checkout"
        />
        <button type="button" className="pf-pick" onClick={pickDir} disabled={busy}>
          选择…
        </button>
        {inferring && !repoPath.trim() && <Busy>查找本地 clone…</Busy>}
        {repoPath.trim() && remoteNwo && (
          <span className={mismatch ? 'pf-tag warn' : 'pf-tag'}>
            {mismatch ? 'remote 不匹配 ⚠' : inferred ? '自动匹配 ✓' : '已匹配 ✓'}
          </span>
        )}
      </label>
      {mismatch && (
        <div className="path-warn derived">
          该目录的 remote 是 <code className="mono">{remoteNwo}</code>,不是 <code className="mono">{preview!.nwo}</code>。
          继续将忽略本地路径、改用临时 checkout;或选对目录以复用本地全量代码。
        </div>
      )}

      {remoteNwo && (
        <div className="prbrowse derived">
          <button
            type="button"
            className={browseOpen ? 'prtoggle open' : 'prtoggle'}
            onClick={() => setBrowseOpen((o) => !o)}
          >
            <span className="pi">
              <GhIcon />
            </span>
            <span className="pl">
              从 <code className="mono">{remoteNwo}</code> 的 open PR 中选择
              {openPrs && openPrs.length > 0 ? <span className="prcount mono">{openPrs.length}</span> : null}
            </span>
            <span className="chev">▸</span>
          </button>
          {browseOpen && (
            <div className="prbox">
              {openPrs === null && (
                <div className="list-loading">
                  <Busy>列举 open PR…</Busy>
                </div>
              )}
              {openPrs?.length === 0 && <div className="list-empty">该仓库没有 open PR。</div>}
              {openPrs && openPrs.length > 0 && (
                <div className="prlist">
                  {openPrs.map((p) => (
                    <div
                      key={p.number}
                      className={preview?.number === p.number ? 'pritem sel' : 'pritem'}
                      onClick={() => {
                        setPrRef(`${remoteNwo}#${p.number}`);
                        setBrowseOpen(false);
                      }}
                    >
                      <span className="num mono">#{p.number}</span>
                      <div className="m">
                        <div className="t">{p.title}</div>
                        <div className="s mono">
                          <span>@{p.author}</span>
                          <span>
                            <span className="a">+{p.additions}</span> <span className="d">−{p.deletions}</span>
                          </span>
                        </div>
                      </div>
                      <span className="go">→</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
