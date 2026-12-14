import { useMemo } from 'react';
import type { SourceKind } from '@shared/domain';
import type { PrAncestor, PrCommit, VbranchSummary } from '@shared/source-discovery';
import { shortOid } from '../../review/source-ref';
import type { BaseOption } from './BasePicker';

/** 祖先链的三态。**探测中与探测失败不能并成一档** —— 见 chainState 处的说明。 */
export type ChainState =
  | { state: 'probing' }
  | { state: 'value'; value: PrAncestor[] }
  | { state: 'error'; message: string };

export const PROBING: ChainState = { state: 'probing' };

/** commit 列表的三态。理由同 ChainState:拉取失败与「没有候选」不能并成一档。 */
export type CommitsState =
  | { state: 'probing' }
  | { state: 'value'; value: PrCommit[] }
  | { state: 'error'; message: string };

export const COMMITS_PROBING: CommitsState = { state: 'probing' };

/**
 * stacked PR 的 base 候选:祖先链的每一环。`[0]` 是 PR 自己的 base,即默认基线。
 * 范围标签按「往下数到这一环为止会把哪几个 PR 算进来」写,列 PR 号而不是分支名 ——
 * 用户脑子里的 stack 是「pr1 → pr2 → pr3」,不是三个分支名。
 */
export function prBaseOptions(chain: PrAncestor[], prNumber: number): BaseOption[] {
  return chain.map((a, i) => {
    const covered = [...chain.slice(0, i).map((x) => x.number), prNumber].filter(
      (n): n is number => n != null,
    );
    return {
      ref: a.ref,
      // number 为空只说明「没有以它为 head 的 open PR」,不等于它就是默认分支 —— 那要后端确认过才敢说
      label: a.number
        ? `PR #${a.number} 的 head${a.title ? ` · ${a.title}` : ''}`
        : a.isDefaultBranch
          ? '仓库默认分支'
          : '普通分支 · 无对应 open PR',
      scope: covered.length <= 1 ? `只审 #${prNumber}` : `含 ${covered.map((n) => `#${n}`).join(' ')}`,
      isDefault: i === 0,
    };
  });
}

/** 链路条上一环的显示名:有 PR 就用号,没有(仓库默认分支)就用分支名。 */
export function ladderLabel(chain: PrAncestor[], ref: string | undefined): string {
  const hit = chain.find((a) => a.ref === ref);
  return hit?.number ? `#${hit.number}` : ref ?? '';
}

/** PR 链路条的节点,自底向上:最远的祖先 → … → 被审的这个 PR。 */
export function prLadderNodes(chain: PrAncestor[], prNumber: number): string[] {
  if (!chain.length) return [];
  return [...chain.map((a) => (a.number ? `#${a.number}` : a.ref)).reverse(), `#${prNumber}`];
}

/**
 * 默认用紧邻的下层分支或所在 worktree 的栈底基线,跟随 `but diff <branch>` 的口径。
 */
export function vbranchStack(branches: VbranchSummary[], selected: VbranchSummary, targetRef: string | null) {
  const lower = branches
    .filter((b) => b.stackId === selected.stackId && b.stackOrder > selected.stackOrder)
    .sort((a, b) => a.stackOrder - b.stackOrder);
  const bottomRef = selected.worktree ? selected.worktree.baseCommit : targetRef;
  const bottomLabel = selected.worktree && bottomRef ? shortOid(bottomRef) : undefined;
  const baseOptions: BaseOption[] = lower.map((b, i) => ({
    ref: b.name,
    label: '同 stack 下层分支',
    scope: coverScope(i + 1),
    isDefault: i === 0,
  }));
  if (bottomRef) {
    baseOptions.push({
      ref: bottomRef,
      displayRef: bottomLabel,
      label: bottomLabel ? 'worktree base' : 'workspace base',
      scope: coverScope(lower.length + 1),
      isDefault: lower.length === 0,
    });
  }
  const nodes = [...(bottomRef ? [bottomRef] : []), ...lower.map((b) => b.name).reverse(), selected.name];
  return { baseOptions, nodes, bottomLabel };
}

/**
 * 普通 git 分支的 base 候选;`detected` 必须是**自动探测**出的那条,不是本次生效的那条。
 *
 * **排除被审分支自己**:选中它并不会得到一份空 diff 就完事 —— 后端列分支时会把等于 base 的那条
 * 剔出去,于是「审核分支」在候选里消失,默认选中的 effect 接手改成 HEAD/首项。一次改 base 的操作
 * 会静默把审核目标也换掉,而界面上只有那一行下拉动过。
 */
export function localBaseOptions(candidates: string[], detected: string, selected: string): BaseOption[] {
  return candidates
    .filter((ref) => ref !== selected)
    .map((ref) => ({
      ref,
      label: ref === detected ? '自动探测的基线' : '',
      scope: '',
      isDefault: ref === detected,
    }));
}

/** 覆盖 N 层时的范围短语。 */
function coverScope(covered: number): string {
  return covered <= 1 ? '只审这一层' : `含 ${covered} 条分支`;
}

/** 底部 CTA 的目标标签(来源 + 已选 ref)。 */
export function useTargetLabel(source: SourceKind, ref: string, headRef = ''): string {
  return useMemo(() => {
    const r = ref.trim();
    if (!r) return '';
    if (source === 'github-pr') {
      const num = r.match(/#?(\d+)\s*$/)?.[1];
      // 钉了 commit 就把它写进目标名:发起前最后一眼看的是这行,「#482」与
      // 「#482 里的某一个提交」是两次不同的审核,不能长得一模一样
      const pin = headRef.trim() ? ` @${shortOid(headRef.trim())}` : '';
      return num ? `GitHub #${num}${pin}` : `GitHub ${r}${pin}`;
    }
    if (source === 'local-branch') return `本地 ${r}`;
    return `vbranch ${r}`;
  }, [source, ref, headRef]);
}
