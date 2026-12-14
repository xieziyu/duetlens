import { useEffect, useMemo, useState } from 'react';
import type { SourceKind } from '@shared/domain';
import type { LocalBranchList, RepoInspection, RepoMode } from '@shared/source-discovery';
import { BaseRow, BaseSection, StackLadder, useDiffStat } from './BasePicker';
import { BranchPicker, BranchSummary, type BranchOption } from './BranchPicker';
import { Busy } from './Busy';
import { localBaseOptions, vbranchStack } from './base-model';
import { baseName, parentDir } from './paths';
import { RepoSwitch } from './RepoSwitch';

export function useRepoBranches({
  checkoutPath,
  inspection,
  inspecting,
  mode,
  selected,
  setSelected,
  baseRef,
  setBaseRef,
}: {
  checkoutPath: string;
  inspection: RepoInspection | null;
  inspecting: boolean;
  mode: RepoMode;
  selected: string | null;
  setSelected: (v: string | null) => void;
  baseRef: string | null;
  setBaseRef: (v: string | null) => void;
}) {
  const [list, setList] = useState<{ key: string; value: LocalBranchList | null; error?: string } | null>(null);
  const listing = mode === 'local' && !!inspection?.isGit;
  const listKey = `${checkoutPath}\u0000${baseRef ?? ''}`;
  const result = listing && list?.key === listKey ? list : null;
  const branchList = result?.value;
  const gb = mode === 'gitbutler' ? inspection?.gitbutler : null;
  const gbBranches = gb?.branches;
  const pending = inspecting || !inspection || (listing && !result);

  useEffect(() => {
    if (!listing) {
      setList(null);
      return;
    }
    let alive = true;
    setList(null);
    window.duetlens.source
      .listLocalBranches(checkoutPath, baseRef || undefined)
      .then((value) => alive && setList({ key: listKey, value }))
      .catch((e: Error) => alive && setList({ key: listKey, value: null, error: e.message ?? String(e) }));
    return () => {
      alive = false;
    };
  }, [checkoutPath, baseRef, listing, listKey]);

  const options = useMemo<BranchOption[]>(() => {
    if (gbBranches) {
      const linked = gbBranches.filter((b) => b.worktree);
      const ordered = linked.length ? [...gbBranches.filter((b) => !b.worktree), ...linked] : gbBranches;
      return ordered.map((b) => ({
        name: b.name,
        group: linked.length ? b.worktree?.name ?? 'Main worktree' : undefined,
        kind: 'vbranch',
        tag: 'vbranch',
        meta: b.fileCount === null ? '改动面未知' : `${b.fileCount} files`,
        detail: [b.hasUncommitted ? '未提交改动' : '', b.commitCount > 0 ? `归属 ${b.commitCount} 个 commit` : '']
          .filter(Boolean)
          .join(' · '),
      }));
    }
    if (!branchList) return [];
    return branchList.branches.map((b) => ({
      name: b.name,
      kind: 'git',
      isHead: b.isHead,
      badge: b.isHead ? 'HEAD' : undefined,
      tag: `← ${branchList.base}`,
      meta: `${b.ahead} commits ahead`,
      detail: b.subject,
      updatedAt: b.updatedAt,
    }));
  }, [gbBranches, branchList]);

  const current = options.find((o) => o.name === selected) ?? null;
  const unavailable = !!gb && (selected === null || (!!selected && !current));
  const linkedHead = gb?.repoPath !== checkoutPath
    ? gbBranches?.find((b) => b.worktree && b.name === inspection?.head)?.name
    : undefined;
  const fallback = linkedHead ?? (options.find((o) => o.isHead) ?? options[0])?.name ?? '';
  const vbranch = gb?.branches.find((b) => b.name === current?.name);
  const stack = gb && vbranch ? vbranchStack(gb.branches, vbranch, gb.targetRef) : null;
  const baseOptions = stack?.baseOptions ?? localBaseOptions(
    branchList?.baseCandidates ?? [], branchList?.detectedBase ?? '', current?.name ?? '',
  );
  const selectedBase = current && baseRef && baseOptions.some((o) => o.ref === baseRef) ? baseRef : '';
  const baseUnavailable = !!stack && (baseRef === null || (!!baseRef && !selectedBase));

  useEffect(() => {
    if (pending || result?.error) return;
    if (unavailable && selected !== null) setSelected(null);
    if (!current && !unavailable && selected !== fallback) setSelected(fallback);
    if (baseUnavailable && baseRef !== null) setBaseRef(null);
    if (!baseUnavailable && baseRef !== '' && !selectedBase) setBaseRef('');
  }, [pending, result, current, unavailable, selected, fallback, baseRef, selectedBase, baseUnavailable, setSelected, setBaseRef]);

  const select = (next: string) => {
    if (gb && next !== selected && baseRef !== '') {
      const nextBranch = gb.branches.find((b) => b.name === next);
      if (nextBranch && !vbranchStack(gb.branches, nextBranch, gb.targetRef).baseOptions.some((o) => o.ref === baseRef)) {
        setBaseRef('');
      }
    }
    setSelected(next);
  };

  const baseIndex = Math.max(0, stack?.nodes.indexOf(selectedBase || baseOptions[0]?.ref || '') ?? -1);
  return {
    listing, pending, options, current, unavailable, select, baseOptions, selectedBase, baseUnavailable, stack, baseIndex,
    effectiveBase: selectedBase || branchList?.base || '',
    listError: result?.error,
  };
}

// ---------- 本地仓库 panel(模式由探测结果决定:虚拟分支 / 普通 git 分支)----------
export function RepoPanel({
  source,
  checkoutPath,
  reviewRepoPath,
  pickDir,
  pickRepo,
  recentRepos,
  inspection: insp,
  inspecting,
  inspectionError,
  refreshInspection,
  mode,
  forceLocal,
  setForceLocal,
  selected,
  setBaseRef,
  branches,
}: {
  source: SourceKind;
  checkoutPath: string;
  reviewRepoPath: string;
  pickDir: () => void;
  pickRepo: (v: string) => void;
  recentRepos: string[];
  inspection: RepoInspection | null;
  inspecting: boolean;
  inspectionError?: string;
  refreshInspection: () => void;
  mode: RepoMode;
  forceLocal: boolean;
  setForceLocal: (v: boolean) => void;
  selected: string;
  setBaseRef: (v: string) => void;
  branches: ReturnType<typeof useRepoBranches>;
}) {
  const { listing, pending, options, current, baseOptions, selectedBase, baseUnavailable, effectiveBase, listError } = branches;
  const noBranches = listing ? `没有相对 ${effectiveBase} 领先的分支` : '该 workspace 暂无 applied 虚拟分支';
  const emptyHint = options.length ? '选择审核分支' : noBranches;
  const stat = useDiffStat({
    source,
    ref: current?.name ?? '',
    repoPath: reviewRepoPath,
    baseRef: selectedBase,
    enabled: !pending && !baseUnavailable && !!current && !!reviewRepoPath,
  });

  if (!checkoutPath) {
    return (
      <div className="src-panel">
        <div className="pick-empty">
          <button type="button" className="pick-cta" onClick={pickDir}>
            选择仓库目录…
          </button>
        </div>
        {recentRepos.length > 0 && (
          <div className="recent-repos">
            <span className="rr-lbl">最近用过</span>
            {recentRepos.slice(0, 5).map((p) => (
              <button key={p} type="button" className="rr-item" title={p} onClick={() => pickRepo(p)}>
                <span className="rr-name mono">{baseName(p)}</span>
                <span className="rr-dir mono">{parentDir(p)}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  const gb = insp?.gitbutler;
  return (
    <div className="src-panel">
      <div className="local-head">
        <span className="lbl">仓库</span>
        <span className="repo-path mono" title={checkoutPath}>
          {checkoutPath}
        </span>
        <RepoSwitch current={checkoutPath} recents={recentRepos} onPick={pickRepo} onBrowse={pickDir} />
        {/* 模式是自动判定的,普通分支这档也要说出来,否则「为什么不是虚拟分支」无处可查 */}
        {listing && insp && !insp.degraded && (
          <span className="mode-chip mono" title={insp.head ? `HEAD: ${insp.head}` : undefined}>
            git 分支
          </span>
        )}
      </div>

      {!insp && inspecting && (
        <div className="list-loading derived">
          <Busy>探测仓库形态…</Busy>
        </div>
      )}

      {insp && !insp.isGit && (
        <div className="gb-hint warn derived">
          ⌂ <b>{checkoutPath}</b> 不是 git 仓库 ·{' '}
          <button type="button" className="link-btn" onClick={pickDir}>
            换个目录
          </button>
        </div>
      )}

      {insp?.degraded && (
        <div className="gb-hint warn derived">
          ⎇ 当前在 <code className="mono">gitbutler/workspace</code> 分支,但
          {insp.degraded === 'but-missing' ? '未找到 but CLI' : '该目录不是 GitButler 项目(未 setup)'} ·
          已按普通 git 分支审核
        </div>
      )}

      {mode === 'gitbutler' && gb && (
        <div className="gb-hint derived">
          ⎇ GitButler workspace · <b>{gb.repoName}</b> · {gb.branches.length} 个 virtual branch ·{' '}
          <button type="button" className="link-btn" onClick={() => setForceLocal(true)}>
            改按普通 git 分支审核
          </button>
        </div>
      )}
      {forceLocal && insp?.mode === 'gitbutler' && (
        <div className="gb-hint derived">
          ⎇ 已改按普通 git 分支审核 ·{' '}
          <button type="button" className="link-btn" onClick={() => setForceLocal(false)}>
            回到虚拟分支
          </button>
        </div>
      )}

      {insp && (listing || mode === 'gitbutler') && (
        <>
          <div className="picker-row">
            <span className="lbl w">审核分支</span>
            <BranchPicker
              options={options}
              value={selected}
              onChange={branches.select}
              loading={listing && pending}
              onOpen={mode === 'gitbutler' ? refreshInspection : undefined}
              emptyHint={listError ? '分支列举失败' : emptyHint}
            />
            {mode === 'gitbutler' && options.length === 0 && !inspectionError && (
              inspecting ? <Busy>刷新中…</Busy> : (
                <button type="button" className="link-btn" onClick={refreshInspection}>刷新分支</button>
              )
            )}
          </div>
          {!pending && branches.unavailable && options.length > 0 && (
            <div className="list-empty derived" role="status">所选分支已不可用</div>
          )}
          <BaseSection>
            {current && baseOptions.length > 0 && (
              <BaseRow options={baseOptions} value={selectedBase} onChange={setBaseRef} stat={stat} invalid={baseUnavailable} />
            )}
            {baseUnavailable && (
              <div className="list-empty derived" role="status">
                所选基线已不可用 ·{' '}
                <button type="button" className="link-btn" onClick={() => setBaseRef('')}>使用默认基线</button>
              </div>
            )}
            {branches.stack && !baseUnavailable && (
              <StackLadder
                nodes={branches.stack.nodes}
                baseIndex={branches.baseIndex}
                bottomLabel={branches.stack.bottomLabel}
              />
            )}
          </BaseSection>
          {current && <BranchSummary option={current} base={listing ? effectiveBase : undefined} />}
          {listError && <div className="start-error derived">{listError}</div>}
        </>
      )}

      {inspectionError && (
        <div className="gb-hint warn derived" role="status">
          <span title={inspectionError}>{insp?.mode === 'gitbutler' ? 'GitButler 刷新失败' : '仓库探测失败'}</span>
          <button type="button" className="link-btn" onClick={refreshInspection}>重试</button>
        </div>
      )}
    </div>
  );
}
