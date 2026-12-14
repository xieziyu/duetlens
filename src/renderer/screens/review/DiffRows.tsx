import { memo, useMemo, type ReactNode } from 'react';
import type { DiffHunk, DiffLine } from '@shared/diff';
import type { Finding, Triage } from '@shared/domain';
import type { FindingEditInput } from '@shared/ipc';
import { hitKey } from './diff-find';
import { highlightLine } from './highlight';
import { InlineCard } from './InlineCard';
import { PencilIcon } from './PencilIcon';

export type DiffView = 'unified' | 'split';

const EMPTY_FINDINGS: Finding[] = [];

/** 某新侧行上的锚点标记(gutter 圆点):agent(codex finding)/ human(用户讨论·手动 finding)。 */
export interface AnchorMark {
  tone: 'agent' | 'human';
  finding?: Finding;
  discussionId?: string;
}

/** gutter 圆点:标记该行有 finding / 讨论,点击跳到对应卡片或 Discussion 线程。 */
function AnchorDot({ mark, onClick }: { mark: AnchorMark; onClick: (m: AnchorMark) => void }) {
  return (
    <span
      className={`anchor ${mark.tone}`}
      title={mark.finding ? '跳到该 finding' : '跳到该 discussion'}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        e.stopPropagation();
        onClick(mark);
      }}
    />
  );
}

interface CardSeg<T> {
  rows: T[];
  /** 该段结尾命中的新侧行号(用于取 finding 卡 / 插 composer);无则 null */
  endAnchor: number | null;
}

/** 把行流按断点切成 [段, (卡/composer), 段, …];断点 = 有 finding 或正是 composeLine。 */
function segmentByAnchor<T>(
  items: { row: T; anchor: number | null }[],
  shouldBreak: (anchor: number) => boolean,
): CardSeg<T>[] {
  const segs: CardSeg<T>[] = [];
  let cur: T[] = [];
  for (const { row, anchor } of items) {
    cur.push(row);
    if (anchor != null && shouldBreak(anchor)) {
      segs.push({ rows: cur, endAnchor: anchor });
      cur = [];
    }
  }
  if (cur.length > 0) segs.push({ rows: cur, endAnchor: null });
  return segs;
}

export interface SplitPair {
  left: DiffLine | null;
  right: DiffLine | null;
}

/** 把 unified 行流配成并排双列:连续 del 与 add 按序两两对齐,context 两侧同行。 */
export function toSplitRows(lines: DiffLine[]): SplitPair[] {
  const rows: SplitPair[] = [];
  let dels: DiffLine[] = [];
  let adds: DiffLine[] = [];
  const flush = () => {
    const n = Math.max(dels.length, adds.length);
    for (let i = 0; i < n; i++) rows.push({ left: dels[i] ?? null, right: adds[i] ?? null });
    dels = [];
    adds = [];
  };
  for (const l of lines) {
    if (l.kind === 'del') dels.push(l);
    else if (l.kind === 'add') adds.push(l);
    else {
      flush();
      rows.push({ left: l, right: l });
    }
  }
  flush();
  return rows;
}

/** hover 才显影的行内批注 ✎(仅新侧行)。 */
function AddThread({
  line,
  text,
  onAddThread,
}: {
  line: number;
  text: string;
  onAddThread?: (line: number, snippet: string) => void;
}) {
  if (!onAddThread) return null;
  return (
    <button
      className="add-thread"
      title="批注这一行"
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        e.stopPropagation();
        onAddThread(line, text.trim().slice(0, 60));
      }}
    >
      <PencilIcon />
    </button>
  );
}

export function LineRow({
  line,
  lang,
  onAddThread,
  anchorByLine,
  onAnchorClick,
}: {
  line: DiffLine;
  lang: string | null;
  onAddThread?: (line: number, snippet: string) => void;
  anchorByLine: Map<number, AnchorMark>;
  onAnchorClick: (mark: AnchorMark) => void;
}) {
  const gutter = line.kind === 'add' ? '＋' : line.kind === 'del' ? '−' : '';
  const lineNo = line.kind === 'del' ? line.oldLine : line.newLine;
  const mark = line.newLine != null ? anchorByLine.get(line.newLine) : undefined;
  const html = line.text === '' ? '&nbsp;' : highlightLine(line.text, lang);
  return (
    <tr
      className={`row${line.kind === 'add' ? ' add' : line.kind === 'del' ? ' del' : ''}`}
      data-new-line={line.newLine ?? undefined}
    >
      <td className="ln" title={line.newLine == null ? undefined : '⌘ + 点击在编辑器中打开'}>
        {lineNo}
        {line.newLine != null && <AddThread line={line.newLine} text={line.text} onAddThread={onAddThread} />}
      </td>
      <td className="gutter">{mark ? <AnchorDot mark={mark} onClick={onAnchorClick} /> : gutter}</td>
      {/* data-hit:⌘F 检索把命中的字符区间画回这一格,见 diff-find.ts */}
      <td className="src" data-hit={hitKey(line)}>
        <span dangerouslySetInnerHTML={{ __html: html }} />
      </td>
    </tr>
  );
}

function SplitCell({
  line,
  side,
  lang,
  precomputedHtml,
  onAddThread,
  mark,
  onAnchorClick,
}: {
  line: DiffLine | null;
  side: 'old' | 'new';
  lang: string | null;
  precomputedHtml?: string;
  onAddThread?: (line: number, snippet: string) => void;
  mark?: AnchorMark;
  onAnchorClick?: (mark: AnchorMark) => void;
}) {
  const lnBase = side === 'new' ? 'ln new' : 'ln';
  const srcBase = side === 'new' ? 'src new' : 'src';
  if (!line) {
    return (
      <>
        <td className={`${lnBase} blank`} />
        <td className={`${srcBase} blank`} />
      </>
    );
  }
  const mod = side === 'new' && line.kind === 'add' ? ' add' : side === 'old' && line.kind === 'del' ? ' del' : '';
  const lineNo = side === 'new' ? line.newLine : line.oldLine;
  const html = precomputedHtml ?? (line.text === '' ? '&nbsp;' : highlightLine(line.text, lang));
  return (
    <>
      <td
        className={`${lnBase}${mod}${mark ? ' has-anchor' : ''}`}
        title={side === 'new' && lineNo != null ? '⌘ + 点击在编辑器中打开' : undefined}
      >
        {mark && onAnchorClick && <AnchorDot mark={mark} onClick={onAnchorClick} />}
        {lineNo}
        {side === 'new' && line.newLine != null && (
          <AddThread line={line.newLine} text={line.text} onAddThread={onAddThread} />
        )}
      </td>
      <td className={srcBase + mod} data-hit={hitKey(line)}>
        <span dangerouslySetInnerHTML={{ __html: html }} />
      </td>
    </>
  );
}

export function SplitRow({
  row,
  lang,
  onAddThread,
  anchorByLine,
  onAnchorClick,
}: {
  row: SplitPair;
  lang: string | null;
  onAddThread?: (line: number, snippet: string) => void;
  anchorByLine: Map<number, AnchorMark>;
  onAnchorClick: (mark: AnchorMark) => void;
}) {
  const mark = row.right?.newLine != null ? anchorByLine.get(row.right.newLine) : undefined;
  const sharedHtml =
    row.left && row.left === row.right
      ? row.left.text === ''
        ? '&nbsp;'
        : highlightLine(row.left.text, lang)
      : undefined;
  return (
    <tr className="row" data-new-line={row.right?.newLine ?? undefined}>
      <SplitCell line={row.left} side="old" lang={lang} precomputedHtml={sharedHtml} />
      <SplitCell
        line={row.right}
        side="new"
        lang={lang}
        precomputedHtml={sharedHtml}
        onAddThread={onAddThread}
        mark={mark}
        onAnchorClick={onAnchorClick}
      />
    </tr>
  );
}

/** 单个 hunk:在锚点行处把 code 表切段插内联卡 / composer(结构:table → 卡 → table)。 */
export const HunkView = memo(function HunkView({
  hunk,
  lang,
  byLine,
  anchorByLine,
  onAnchorClick,
  focusFindingId,
  view,
  currentRound,
  onTriage,
  onUpdate,
  onDiscussFinding,
  onAddThread,
  composeLine,
  composeNode,
}: {
  hunk: DiffHunk;
  lang: string | null;
  byLine: Map<number, Finding[]>;
  anchorByLine: Map<number, AnchorMark>;
  onAnchorClick: (mark: AnchorMark) => void;
  focusFindingId: string | null;
  view: DiffView;
  currentRound: number;
  onTriage?: (finding: Finding, triage: Triage, reason?: string | null) => void;
  onUpdate?: (input: FindingEditInput) => void;
  onDiscussFinding?: (finding: Finding) => void;
  onAddThread?: (line: number, snippet: string) => void;
  composeLine: number | null;
  composeNode: ReactNode;
}) {
  const textByNewLine = useMemo(() => {
    const m = new Map<number, string>();
    for (const l of hunk.lines) if (l.newLine != null) m.set(l.newLine, l.text);
    return m;
  }, [hunk.lines]);

  const splitSegments = useMemo(() => {
    if (view !== 'split') return null;
    const shouldBreak = (anchor: number) => byLine.has(anchor) || anchor === composeLine;
    return segmentByAnchor(
      toSplitRows(hunk.lines).map((r) => ({ row: r, anchor: r.right?.newLine ?? null })),
      shouldBreak,
    );
  }, [view, hunk.lines, byLine, composeLine]);

  const unifiedSegments = useMemo(() => {
    if (view === 'split') return null;
    const shouldBreak = (anchor: number) => byLine.has(anchor) || anchor === composeLine;
    return segmentByAnchor(
      hunk.lines.map((l) => ({ row: l, anchor: l.newLine })),
      shouldBreak,
    );
  }, [view, hunk.lines, byLine, composeLine]);

  const cards = (line: number | null) =>
    (line != null ? byLine.get(line) ?? EMPTY_FINDINGS : EMPTY_FINDINGS).map((f) => (
      <InlineCard
        key={f.id}
        finding={f}
        focused={f.id === focusFindingId}
        originalLine={textByNewLine.get(f.line)}
        currentRound={currentRound}
        onTriage={onTriage}
        onUpdate={onUpdate}
        onDiscuss={onDiscussFinding}
      />
    ));

  return (
    <div className="hunk">
      <div className="hunk-label">
        @@ -{hunk.oldStart},{hunk.oldCount} +{hunk.newStart},{hunk.newCount} @@
        {hunk.section && <span className="ctx">{hunk.section}</span>}
      </div>
      {splitSegments
        ? splitSegments.map((seg, i) => (
            <div key={i}>
              <div className="code-scroll">
                <table className="code split">
                  <tbody>
                    {seg.rows.map((r, j) => (
                      <SplitRow
                        key={j}
                        row={r}
                        lang={lang}
                        onAddThread={onAddThread}
                        anchorByLine={anchorByLine}
                        onAnchorClick={onAnchorClick}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
              {cards(seg.endAnchor)}
              {seg.endAnchor === composeLine && composeNode}
            </div>
          ))
        : unifiedSegments?.map((seg, i) => (
            <div key={i}>
              <div className="code-scroll">
                <table className="code unified">
                  <tbody>
                    {seg.rows.map((l, j) => (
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
              {cards(seg.endAnchor)}
              {seg.endAnchor === composeLine && composeNode}
            </div>
          ))}
    </div>
  );
});
