import { run } from './exec';

/**
 * 默认基线的探测口径 —— **入口与 Source 必须共用这一份**。
 *
 * review 的 `base_ref` 留空表示「跟随该 source 的默认基线」,于是这条规则会被问到两次:
 * 入口列分支时问一次(算 ahead、显示 ← base),真正拉 diff 与每一轮复审时再问一次。
 * 两处各存一份候选表的话,只有 `develop` 而没有 main/master 的仓库会一边显示「← develop ·
 * 1 commits ahead」、一边把整段历史当成改动面拉进来(少一档就回落到根提交),而界面上
 * 没有任何地方看得出这个分歧。
 */
export const BASE_ORDER = ['origin/main', 'origin/master', 'main', 'master', 'develop'];

/** 按 {@link BASE_ORDER} 从已知 ref 集合里挑第一条(供已有 for-each-ref 结果的调用方复用,避免重复 spawn)。 */
export function pickBaseFromRefs(refs: ReadonlySet<string>): string | null {
  for (const b of BASE_ORDER) {
    if (hasNamedRef(refs, b)) return b;
  }
  return null;
}

/** `refs` 为 `git for-each-ref --format=%(refname)` 的完整 ref 名集合。 */
export function hasNamedRef(refs: ReadonlySet<string>, shortName: string): boolean {
  if (refs.has(shortName)) return true;
  if (shortName.includes('/')) {
    return refs.has(`refs/remotes/${shortName}`) || refs.has(`refs/heads/${shortName}`);
  }
  return refs.has(`refs/heads/${shortName}`) || refs.has(`refs/tags/${shortName}`);
}

/** 按 {@link BASE_ORDER} 取第一条存在的 ref;都不存在则回落到根提交(全量审)。 */
export async function detectBaseRef(repo: string): Promise<string> {
  try {
    const raw = await run('git', [
      '-C', repo, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags',
    ]);
    const refs = new Set(raw.split('\n').filter(Boolean));
    const hit = pickBaseFromRefs(refs);
    if (hit) return hit;
  } catch {
    // 非标准 ref 布局时退回逐条 rev-parse
    for (const b of BASE_ORDER) {
      if (await refExists(repo, b)) return b;
    }
  }
  const root = (await run('git', ['-C', repo, 'rev-list', '--max-parents=0', 'HEAD'])).trim();
  return root.split('\n')[0];
}

export async function refExists(repo: string, ref: string): Promise<boolean> {
  try {
    await run('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', ref]);
    return true;
  } catch {
    return false;
  }
}
