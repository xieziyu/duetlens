/**
 * 入口发起页的来源发现:轻量只读查询(gh 登录检测、PR 预览/列举、
 * 本地仓库模式探测与分支列举、目录 remote 归属)。
 * 不进入 Source 的 prepare/diff 生命周期,仅为发起前的选择器供数据。
 */
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  DiffStat,
  GitButlerStatus,
  PrAncestor,
  LocalBranchList,
  LocalBranchSummary,
  PrCommit,
  PrPreview,
  PrSummary,
  RepoInspection,
  RepoRemoteInfo,
  VbranchSummary,
} from '@shared/source-discovery';
import { parseUnifiedDiff } from '@shared/diff';
import { BASE_ORDER, detectBaseRef, hasNamedRef, pickBaseFromRefs } from './base-ref';
import { createSource } from './create-source';
import { run } from './exec';
import { gitButlerDiff } from './gitbutler-source';
import {
  gitHeadRef,
  gitToplevel,
  readGitButlerStatus,
  readGitButlerWorktrees,
  readMainGitWorktree,
  realWorktreePath,
  type ButStatus,
} from './gitbutler-workspace';
import { fetchPrCommits, resolvePrRef } from './github-pr-source';
import type { ReviewTarget } from './source';

/** `gh auth status` 退出码非 0 即未登录;命令缺失(未装 gh)同样视为不可用。 */
export async function checkGhAuth(): Promise<boolean> {
  try {
    await run('gh', ['auth', 'status']);
    return true;
  } catch {
    return false;
  }
}

/** 解析单个 PR 预览;ref 缺 owner/repo 时用 repoPath 推断。失败向上抛(前端展示解析失败态)。 */
export async function previewPr(ref: string, repoPath?: string): Promise<PrPreview> {
  const { nwo, num } = await resolvePrRef(ref, repoPath);
  const json = await run('gh', [
    'pr', 'view', num, '--repo', nwo,
    '--json', 'number,title,author,additions,deletions,changedFiles,url,baseRefName',
  ]);
  const m = JSON.parse(json) as {
    number: number;
    title: string;
    author: { login: string };
    additions: number;
    deletions: number;
    changedFiles: number;
    url: string;
    baseRefName: string;
  };
  return {
    nwo,
    number: m.number,
    title: m.title,
    author: m.author?.login ?? '',
    additions: m.additions,
    deletions: m.deletions,
    changedFiles: m.changedFiles,
    url: m.url,
    baseRef: m.baseRefName,
  };
}

/** 顺着 base 往下最多摸几层;stacked PR 现实里两三层,给足余量同时兜住成环。 */
const PR_CHAIN_DEPTH = 8;

/**
 * 被审 PR 的祖先链,自近及远:`[0]` 就是这个 PR 自己的 base(即默认基线),
 * 之后每一层是「以上一层 base 为 head 的那个 PR」的 base,直到摸不到 PR 为止。
 *
 * 这条链就是 stacked PR 的形状本身 —— 用户想「pr1 对 pr3」时,要选的正是链上某一环,
 * 而不必自己记住 pr1 的分支叫什么。
 *
 * 每层一次 `gh` 调用,故封了深度;`seen` 兼防分支互为 base 时成环。
 *
 * **第一层与后续层对失败的处理刻意不同**:摸到一半失败就把已有的几层返回(链短一点仍然可用,
 * 报错反而把默认那档也一起没收);但**第一层失败必须抛** —— 有效 PR 一定有 base,空链只可能是
 * 探测本身没成,咽下去会让一次限流/断网伪装成「这个 PR 不是 stacked」,界面连重试的口子都不给。
 */
export async function prBaseChain(ref: string, repoPath?: string): Promise<PrAncestor[]> {
  const { nwo, num } = await resolvePrRef(ref, repoPath);
  const chain: PrAncestor[] = [];
  const seen = new Set<string>();
  const [firstCursor, defaultBranch] = await Promise.all([prBaseRef(nwo, num), repoDefaultBranch(nwo)]);
  let cursor = firstCursor;

  for (let i = 0; i < PR_CHAIN_DEPTH && cursor && !seen.has(cursor); i++) {
    seen.add(cursor);
    const parent = await prByHead(nwo, cursor);
    chain.push({
      ref: cursor,
      number: parent?.number ?? null,
      title: parent?.title ?? null,
      isDefaultBranch: !!defaultBranch && cursor === defaultBranch,
    });
    if (!parent) break; // 这一层没有对应 PR,链到此为止
    cursor = parent.baseRefName;
  }
  return chain;
}

/** PR 里的 commit 列表(旧→新);超过封顶值只给最新的那段,见 {@link fetchPrCommits}。 */
export async function listPrCommits(ref: string, repoPath?: string): Promise<PrCommit[]> {
  const { nwo, num } = await resolvePrRef(ref, repoPath);
  return (await fetchPrCommits(nwo, num)).commits;
}

/** 仓库默认分支名;取不到返回 null(那就别去断言某一环是不是它)。 */
async function repoDefaultBranch(nwo: string): Promise<string | null> {
  try {
    const out = await run('gh', [
      'repo', 'view', nwo, '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name',
    ]);
    return out.trim() || null;
  } catch {
    return null;
  }
}

async function prBaseRef(nwo: string, num: string): Promise<string> {
  const json = await run('gh', ['pr', 'view', num, '--repo', nwo, '--json', 'baseRefName']);
  return (JSON.parse(json) as { baseRefName: string }).baseRefName;
}

/**
 * 以某分支为 head 的 PR(open);没有则 null —— 那一层就不是一个 PR,而是普通分支。
 *
 * **`gh pr list --head` 只按分支名过滤**(它的帮助里明写不支持 `<owner>:<branch>`),于是 fork 里
 * 一条同名分支的 PR 会一并命中 —— 拿它的 base 接着往下摸,整条链就串到了不相干的分支上。
 * 故多取几条、只认 head 在本仓库的那些。
 *
 * 同仓库仍有多条同名 head 时**返回 null 断链**,不静默挑一条:挑错会让 base 候选看起来正常、
 * 实际比的是另一条线,而断链只是少给几个候选,默认那档照旧可用。
 */
async function prByHead(
  nwo: string,
  head: string,
): Promise<{ number: number; title: string; baseRefName: string } | null> {
  try {
    const json = await run('gh', [
      'pr', 'list', '--repo', nwo, '--head', head, '--state', 'open', '--limit', '10',
      '--json', 'number,title,baseRefName,isCrossRepository',
    ]);
    const rows = JSON.parse(json) as {
      number: number;
      title: string;
      baseRefName: string;
      isCrossRepository: boolean;
    }[];
    const own = rows.filter((r) => !r.isCrossRepository);
    return own.length === 1 ? own[0] : null;
  } catch {
    return null;
  }
}

/** 列举某仓库最近的 open PR(nwo 或本地仓库路径二选一)。 */
export async function listOpenPrs(opts: { nwo?: string; repoPath?: string; limit?: number }): Promise<PrSummary[]> {
  const args = ['pr', 'list', '--state', 'open', '--limit', String(opts.limit ?? 20),
    '--json', 'number,title,author,additions,deletions,updatedAt'];
  if (opts.nwo) args.push('--repo', opts.nwo);
  const json = await run('gh', args, opts.repoPath);
  const rows = JSON.parse(json) as {
    number: number;
    title: string;
    author: { login: string };
    additions: number;
    deletions: number;
    updatedAt: string;
  }[];
  return rows.map((r) => ({
    number: r.number,
    title: r.title,
    author: r.author?.login ?? '',
    additions: r.additions,
    deletions: r.deletions,
    updatedAt: r.updatedAt,
  }));
}

/** 读某本地目录的 remote 归属(nameWithOwner);非 git / 无 gh 返回 null。 */
export async function getRepoRemote(repoPath: string): Promise<RepoRemoteInfo> {
  try {
    const out = await run('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], repoPath);
    return { nwo: out.trim() || null };
  } catch {
    return { nwo: null };
  }
}

/**
 * 由 PR 的 owner/repo 反推本机已 clone 的仓库路径,便于粘贴 PR 链接后自动复用本地全量代码。
 * 匹配以 origin remote 的 nameWithOwner 为准(大小写不敏感),命中即返回,全程离线、无 gh。
 * priorPaths 为历史审核用过的仓库路径(最近在前),既作直接候选、其父目录又作扫描根。
 */
/** 有界并发 map,保持原数组顺序。 */
async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function inferLocalRepo(nwo: string, priorPaths: string[]): Promise<string | null> {
  const target = nwo.toLowerCase();
  const [owner, repoName] = nwo.split('/');
  if (!owner || !repoName) return null;

  // Tier 1:历史用过的路径有界并行探测,结果仍按最近优先命中
  if (priorPaths.length) {
    const nwos = await mapBounded(priorPaths, 8, (p) => gitRemoteNwo(p));
    const idx = nwos.findIndex((r) => r?.toLowerCase() === target);
    if (idx >= 0) return priorPaths[idx];
  }

  // Tier 2:<root>/<repoName> 同名目录并行直探(纯文件读,速度快)
  const cands = candidateRoots(priorPaths, owner).map((root) => path.join(root, repoName));
  if (cands.length) {
    const nwos = await mapBounded(cands, 8, (c) => readGitConfigNwo(c));
    const idx = nwos.findIndex((r) => r?.toLowerCase() === target);
    if (idx >= 0) return cands[idx];
  }
  return null;
}

const INFER_ROOTS = [
  'Projects', 'projects', 'Developer', 'dev', 'Code', 'code',
  'src', 'repos', 'workspace', 'work', 'git', 'GitHub', 'github',
  path.join('Documents', 'GitHub'),
];

/** 反推扫描的候选根:历史仓库的父目录 + 常见开发目录 + go 布局的 owner 目录。 */
function candidateRoots(priorPaths: string[], owner: string): string[] {
  const home = os.homedir();
  const set = new Set<string>();
  for (const p of priorPaths) set.add(path.dirname(p));
  for (const r of INFER_ROOTS) set.add(path.join(home, r));
  set.add(path.join(home, 'go', 'src', 'github.com', owner));
  return [...set];
}

/** origin remote 的 nameWithOwner(去 .git 后缀);非 git / 无 origin 返回 null。用 git 命令,兼容各种 .git 形态。 */
async function gitRemoteNwo(repoPath: string): Promise<string | null> {
  try {
    return parseRemoteNwo((await run('git', ['-C', repoPath, 'remote', 'get-url', 'origin'])).trim());
  } catch {
    return null;
  }
}

/** 直接读 .git/config 取 origin nwo:比 spawn git 快得多,用于浅扫大量目录;非常规 clone(.git 为文件)返回 null。 */
async function readGitConfigNwo(dir: string): Promise<string | null> {
  try {
    const cfg = await readFile(path.join(dir, '.git', 'config'), 'utf8');
    const m = cfg.match(/\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/);
    return m ? parseRemoteNwo(m[1]) : null;
  } catch {
    return null;
  }
}

/** 从 remote URL 解析 owner/repo,兼容 git@host:owner/repo.git、ssh://、https:// 三种写法。 */
function parseRemoteNwo(url: string): string | null {
  const m = url.match(/github\.com[:/]+([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * 列举本地分支(相对 base 领先若干 commit),按最近提交时间倒序,取前 limit 个。
 * base 缺省自动探测默认分支;同时给出常见 base 候选供切换。
 */
export async function listLocalBranches(
  repoPath: string,
  baseRef?: string,
  limit = 30,
): Promise<LocalBranchList> {
  // 一次 for-each-ref 同时拿到本地分支、默认基线判定与 base 候选,替代原本 40+ 次串行 git spawn
  const [headRaw, refsRaw] = await Promise.all([
    run('git', ['-C', repoPath, 'rev-parse', '--abbrev-ref', 'HEAD']),
    run('git', [
      '-C', repoPath, 'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname)%1f%(refname:short)%1f%(committerdate:unix)%1f%(subject)',
      'refs/heads', 'refs/remotes', 'refs/tags',
    ]),
  ]);
  const head = headRaw.trim();
  const allRefs = new Set<string>();
  const localHeads: Array<{ name: string; unix: number; subject: string }> = [];

  for (const line of refsRaw.split('\n')) {
    if (!line) continue;
    const [full, short, unix, subject] = line.split('\x1f');
    if (!full) continue;
    allRefs.add(full);
    if (full.startsWith('refs/heads/') && short) {
      localHeads.push({ name: short, unix: Number(unix) || 0, subject: subject ?? '' });
    }
  }

  // 探测独立于调用方给的 base:两者同源会让「用户选的」冒充「自动探测的」(见 LocalBranchList)
  const detectedBase = pickBaseFromRefs(allRefs) ?? (await detectBaseRef(repoPath));
  const base = baseRef?.trim() || detectedBase;

  const targetHeads = localHeads.slice(0, limit).filter((b) => b.name !== base);
  const branches: LocalBranchSummary[] = await mapBounded(targetHeads, 8, async (b) => {
    let ahead = 0;
    try {
      ahead = Number((await run('git', ['-C', repoPath, 'rev-list', '--count', `${base}..${b.name}`])).trim()) || 0;
    } catch {
      // base 不可比较(如 base 不存在):领先数记 0,不阻断列举
    }
    return { name: b.name, isHead: b.name === head, ahead, updatedAt: b.unix * 1000, subject: b.subject };
  });

  const baseCandidates: string[] = [];
  for (const b of [detectedBase, ...BASE_ORDER]) {
    if (!baseCandidates.includes(b) && (b === detectedBase || hasNamedRef(allRefs, b))) {
      baseCandidates.push(b);
    }
  }
  for (const h of localHeads.slice(0, BASE_BRANCH_LIMIT)) {
    if (!baseCandidates.includes(h.name)) baseCandidates.push(h.name);
  }
  return { base, detectedBase, baseCandidates, branches };
}

const WORKSPACE_BRANCH = 'gitbutler/workspace';

export async function inspectRepo(repoPath: string): Promise<RepoInspection> {
  const root = await gitToplevel(repoPath);
  const resolved = root ?? repoPath;
  const base: RepoInspection = {
    repoPath: resolved,
    repoName: path.basename(path.resolve(resolved)),
    isGit: !!root,
    head: null,
    mode: 'local',
    gitbutler: null,
    degraded: null,
  };
  if (!root) return base;

  const [headRef, main] = await Promise.all([gitHeadRef(root), readMainGitWorktree(root)]);
  const head = headRef?.replace(/^refs\/heads\//, '') ?? null;
  const local = { ...base, head };
  if (head !== WORKSPACE_BRANCH && !main?.hasLinked) return local;

  const mainPath = main?.repoPath ?? root;
  const isMain = root === mainPath;
  const status = await readGitButlerStatus(mainPath);
  if (status) {
    let isWorkspace = isMain && (head === WORKSPACE_BRANCH || !!status.worktrees?.length);
    if (!isWorkspace && main?.hasLinked) {
      const paths = await readGitButlerWorktrees(mainPath);
      if (paths.kind === 'available') {
        if (isMain) {
          isWorkspace = paths.active.length > 0;
        } else {
          const active = paths.active.find((tree) => tree.refName === headRef);
          isWorkspace = !!active && (await realWorktreePath(active)) === root;
        }
      }
    }
    if (isWorkspace) {
      return { ...local, mode: 'gitbutler', gitbutler: await summarizeGitButler(mainPath, status) };
    }
  }
  if (!isMain || head !== WORKSPACE_BRANCH) return local;
  return { ...local, degraded: (await butInstalled()) ? 'not-setup' : 'but-missing' };
}

async function butInstalled(): Promise<boolean> {
  try {
    await run('but', ['--version']);
    return true;
  } catch {
    return false;
  }
}

/** 探测目录是否 GitButler workspace,并列举其活动虚拟分支。 */
export async function detectGitButler(repoPath: string): Promise<GitButlerStatus> {
  const inspection = await inspectRepo(repoPath);
  return inspection.gitbutler ?? {
    isWorkspace: false,
    repoPath: inspection.repoPath,
    repoName: inspection.repoName,
    branches: [],
    targetRef: null,
  };
}

async function summarizeGitButler(repoPath: string, status: ButStatus): Promise<GitButlerStatus> {
  const listed = new Map<string, Omit<VbranchSummary, 'fileCount'>>();
  for (const [si, stack] of status.stacks.entries()) {
    // assignedChanges 是整条 lane 的未提交部分,不含各 branch 已提交的那些
    const hasUncommitted = (stack.assignedChanges?.length ?? 0) > 0;
    for (const [stackOrder, branch] of (stack.branches ?? []).entries()) {
      if (listed.has(branch.name)) continue;
      listed.set(branch.name, {
        name: branch.name,
        commitCount: branch.commits?.length ?? 0,
        hasUncommitted,
        stackId: `main:${si}`,
        stackOrder,
      });
    }
  }
  for (const tree of status.worktrees ?? []) {
    const worktree = { name: tree.name, baseCommit: tree.base?.commitId ?? null };
    const hasUncommitted = (tree.uncommittedChanges?.length ?? 0) > 0;
    // status 将主工作区和独立 worktree 的 stack 都按栈顶到栈底排列。
    for (const [stackOrder, branch] of (tree.branches ?? []).entries()) {
      if (listed.get(branch.name)?.worktree) continue;
      listed.set(branch.name, {
        name: branch.name,
        commitCount: branch.commits?.length ?? 0,
        hasUncommitted,
        stackId: `worktree:${tree.name}`,
        stackOrder,
        worktree,
      });
    }
  }
  // 计量按 `but diff <branch>` 现算:那正是 GitButlerSource 取 diff 用的命令,
  // 于是入口卡片上的 N files 与进屏后看到的改动面天然同一个数。
  // 不去并集各 commit 的文件清单 —— 那是"历史触达过",后一个 commit 把前一个改回去时会多算。
  const [branches, targetRef] = await Promise.all([
    Promise.all(
      [...listed.values()].map(async (b) => ({ ...b, fileCount: await countDiffFiles(repoPath, b.name) })),
    ),
    gitButlerTargetRef(repoPath),
  ]);
  return {
    isWorkspace: true,
    repoPath,
    repoName: path.basename(repoPath),
    branches,
    targetRef,
  };
}

/**
 * 虚拟分支相对 base 的净改动文件数。取不到回 **null 而不是 0** —— 分支与同名 tag 冲突时
 * `gitButlerDiff` 现在是明确抛错的,折成 0 会把一条改了几十个文件的分支画成空分支,
 * 用户照着这个数跳过它。算不出就说算不出,不阻断整张列表。
 */
async function countDiffFiles(repoPath: string, branch: string): Promise<number | null> {
  try {
    return parseUnifiedDiff(await gitButlerDiff(repoPath, branch)).length;
  } catch {
    return null;
  }
}

/**
 * 选定 base 后的改动面。**刻意绕一圈 source 而不另写一条 git 命令** —— 卡片上的数与进屏后
 * 的改动面必须由同一次构造得出,各算各的迟早分家(见 CLAUDE.md「改动面计量」)。
 */
export async function diffStat(target: ReviewTarget): Promise<DiffStat> {
  const source = createSource(target);
  try {
    await source.prepare();
    const files = parseUnifiedDiff(await source.getDiff());
    return {
      files: files.length,
      additions: files.reduce((n, f) => n + f.additions, 0),
      deletions: files.reduce((n, f) => n + f.deletions, 0),
    };
  } finally {
    await source.dispose();
  }
}

/**
 * workspace 的目标分支(整条 stack 的底)。but status 的 JSON 只给 mergeBase 的 commitId,
 * 没有名字;而 base 要落库、要在界面上显示,拿得住的是这条 git config 里的 ref 名。
 */
async function gitButlerTargetRef(repoPath: string): Promise<string | null> {
  try {
    const raw = (await run('git', ['-C', repoPath, 'config', '--get', 'gitbutler.project.targetref'])).trim();
    return raw.replace(/^refs\/remotes\//, '').replace(/^refs\/heads\//, '') || null;
  } catch {
    return null;
  }
}

/** github-pr review 的 PR 网页地址;ref 缺 owner/repo 时用 repoPath 推断,推断不出向上抛。 */
export async function resolvePrUrl(ref: string, repoPath?: string): Promise<string> {
  const { nwo, num } = await resolvePrRef(ref, repoPath);
  return `https://github.com/${nwo}/pull/${num}`;
}

/** base 候选里本地分支最多列几条(默认分支那几档之外);再多就该用筛选而不是往下滚。 */
const BASE_BRANCH_LIMIT = 20;
