import type { DiffHunk, DiffLine } from '@shared/diff';
import { LineRow, SplitRow, type AnchorMark, type DiffView } from './DiffRows';

/** 每次点「展开」揭示的行数(diff 外上下文);贴近改动逐块展开,超大间隙不一次性铺满。 */
export const CTX_CHUNK = 40;

/** diff 未覆盖的隐藏区间(hunk 之间 / 首尾),供按需展开新侧上下文。 */
export interface Gap {
  key: string;
  side: 'lead' | 'mid' | 'trail';
  /** 首个隐藏新侧行号 */
  newFrom: number;
  /** 末个隐藏新侧行号;trail 未知(取文件行数),先置 MAX 待拉全文后收敛 */
  newTo: number;
  /** oldLine = newLine + oldOffset(区间内不变) */
  oldOffset: number;
}

/** 由 hunk 头推出各隐藏区间(首部 / hunk 间 / 尾部);行号信息足以定位,不需文件内容。 */
export function buildGaps(hunks: DiffHunk[]): { lead: Gap | null; between: (Gap | null)[]; trail: Gap | null } {
  if (hunks.length === 0) return { lead: null, between: [], trail: null };
  const first = hunks[0];
  const lead: Gap | null =
    first.newStart > 1
      ? { key: 'lead', side: 'lead', newFrom: 1, newTo: first.newStart - 1, oldOffset: first.oldStart - first.newStart }
      : null;
  const between: (Gap | null)[] = [];
  for (let i = 0; i < hunks.length - 1; i++) {
    const a = hunks[i];
    const b = hunks[i + 1];
    const newFrom = a.newStart + a.newCount;
    const newTo = b.newStart - 1;
    between.push(
      newFrom <= newTo
        ? {
            key: `mid-${i}`,
            side: 'mid',
            newFrom,
            newTo,
            oldOffset: a.oldStart + a.oldCount - (a.newStart + a.newCount),
          }
        : null,
    );
  }
  const last = hunks[hunks.length - 1];
  const trailFrom = last.newStart + last.newCount;
  const trail: Gap = {
    key: 'trail',
    side: 'trail',
    newFrom: trailFrom,
    newTo: Number.MAX_SAFE_INTEGER,
    oldOffset: last.oldStart + last.oldCount - (last.newStart + last.newCount),
  };
  return { lead, between, trail };
}

function ctxLine(n: number, lines: string[], oldOffset: number): DiffLine {
  return { kind: 'context', oldLine: n + oldOffset, newLine: n, text: lines[n - 1] ?? '' };
}

/** reveal 记账的键:同一份 gap.key 在不同文件里会重名。分隔符用 NUL —— 路径里可能有空格。 */
export function revealKey(path: string, gapKey: string): string {
  return `${path}\u0000${gapKey}`;
}

/** diff 外上下文缓存,连同它属于哪一版 diff。 */
export interface CtxCache {
  gen: number;
  lines: Record<string, string[]>;
  loading: Record<string, boolean>;
  reveal: Record<string, number>;
}

export const emptyCtx = (gen: number): CtxCache => ({ gen, lines: {}, loading: {}, reveal: {} });

export function withCtx(cache: CtxCache, gen: number, update: (c: CtxCache) => CtxCache): CtxCache {
  if (gen < cache.gen) return cache;
  return update(cache.gen === gen ? cache : emptyCtx(gen));
}

export function revealedGapLines(gap: Gap, fileLines: string[] | null, revealed: number): DiffLine[] {
  if (!fileLines || revealed <= 0) return [];
  const newTo = gap.side === 'trail' ? fileLines.length : gap.newTo;
  return gap.side === 'lead'
    ? Array.from({ length: revealed }, (_, i) => ctxLine(newTo - revealed + 1 + i, fileLines, gap.oldOffset))
    : Array.from({ length: revealed }, (_, i) => ctxLine(gap.newFrom + i, fileLines, gap.oldOffset));
}

function ContextTable({
  lines,
  view,
  lang,
  onAddThread,
  anchorByLine,
  onAnchorClick,
}: {
  lines: DiffLine[];
  view: DiffView;
  lang: string | null;
  onAddThread?: (line: number, snippet: string) => void;
  anchorByLine: Map<number, AnchorMark>;
  onAnchorClick: (mark: AnchorMark) => void;
}) {
  return view === 'split' ? (
    <div className="code-scroll">
      <table className="code split">
        <tbody>
          {lines.map((l, j) => (
            <SplitRow
              key={j}
              row={{ left: l, right: l }}
              lang={lang}
              onAddThread={onAddThread}
              anchorByLine={anchorByLine}
              onAnchorClick={onAnchorClick}
            />
          ))}
        </tbody>
      </table>
    </div>
  ) : (
    <div className="code-scroll">
      <table className="code unified">
        <tbody>
          {lines.map((l, j) => (
            <LineRow
              key={j}
              line={l}
              lang={lang}
              onAddThread={onAddThread}
              anchorByLine={anchorByLine}
              onAnchorClick={onAnchorClick}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function gapLabel(side: Gap['side'], remaining: number | null): string {
  if (remaining == null) return '展开下方未改动 · 至文件末尾';
  const many = remaining > CTX_CHUNK;
  const n = many ? CTX_CHUNK : remaining;
  if (side === 'lead') return many ? `展开上方 ${n} 行` : `展开上方 ${n} 行未改动`;
  if (side === 'trail') return many ? `展开下方 ${n} 行` : `展开下方 ${n} 行 · 至文件末尾`;
  return many ? `展开 ${n} 行` : `展开 ${n} 行未改动`;
}

/** 隐藏区间的整行展开条:贴近改动逐块揭示未改动上下文。 */
export function GapExpander({
  gap,
  view,
  lang,
  fileLines,
  loading,
  revealed,
  onExpand,
  onAddThread,
  anchorByLine,
  onAnchorClick,
}: {
  gap: Gap;
  view: DiffView;
  lang: string | null;
  fileLines: string[] | null;
  loading: boolean;
  revealed: number;
  onExpand: () => void;
  onAddThread?: (line: number, snippet: string) => void;
  anchorByLine: Map<number, AnchorMark>;
  onAnchorClick: (mark: AnchorMark) => void;
}) {
  const bounded = gap.side !== 'trail' || fileLines != null;
  const newTo = gap.side === 'trail' && fileLines ? fileLines.length : gap.newTo;
  if (bounded && newTo < gap.newFrom) return null;
  const total = bounded ? Math.max(0, newTo - gap.newFrom + 1) : null;
  const remaining = total == null ? null : Math.max(0, total - revealed);
  const ctxProps = { view, lang, onAddThread, anchorByLine, onAnchorClick };

  const revealedLines = revealedGapLines(gap, fileLines, revealed);
  const revealedTable = revealedLines.length > 0 ? <ContextTable lines={revealedLines} {...ctxProps} /> : null;

  if (remaining === 0) return revealedTable;

  const hiddenFrom = gap.side === 'lead' ? gap.newFrom : gap.newFrom + revealed;
  const hiddenTo = gap.side === 'lead' ? newTo - revealed : newTo;
  const rng = remaining == null ? '' : hiddenFrom === hiddenTo ? `${hiddenFrom}` : `${hiddenFrom}–${hiddenTo}`;

  const bar = (
    <div className="gap-bar" title="展开未改动代码" onClick={loading ? undefined : onExpand}>
      <span className="gap-pill">
        <span className="gap-ic">↕</span>
        <span className="gap-label">{loading ? '载入中…' : gapLabel(gap.side, remaining)}</span>
        {rng && <span className="gap-rng">{rng}</span>}
      </span>
    </div>
  );

  return gap.side === 'lead' ? (
    <>
      {bar}
      {revealedTable}
    </>
  ) : (
    <>
      {revealedTable}
      {bar}
    </>
  );
}
