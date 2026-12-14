import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ZodError } from 'zod';
import {
  FINDING_CATEGORIES,
  RESOLUTIONS_REQUIRING_NOTE,
  SUMMARY_FILES_LIMIT,
  type TurnKind,
} from '@shared/domain';
import { MCP_ARG, MCP_TOOL } from '@shared/mcp-contract';
import type { CodeSearchResult } from '../source/source';

const CATEGORY_HINT = `建议取值:${FINDING_CATEGORIES.join(' / ')}`;

/**
 * 工具调用当下这一 turn 的语义。
 * - `apply`:机审/自检轮,写 finding 的工具直接落库(reviewer 不在场,拦下来只会卡死自检)。
 * - `propose`:追问轮,一律先记成待确认提案 —— 回给 agent 的文本也要说清「尚未生效」,
 *   否则它会在回复里宣称已经改好,而屏上根本没变。
 */
export type McpWriteMode = 'apply' | 'propose';

/** 按 turn 类型查表,而不是记一个布尔:新增 turn 类型时,每处闸门都被编译器逼着表态。 */
export const WRITE_MODE: Record<TurnKind, McpWriteMode> = {
  scan: 'apply',
  selfcheck: 'apply',
  followup: 'propose',
};

/** ingress 校验失败的统一应答:把问题原样说给 agent,让它补齐重来,而不是静默丢掉。 */
export const reject = (tool: string, error: ZodError) => ({
  content: [
    {
      type: 'text' as const,
      text: `${tool} 参数不合法,未记录:${error.issues.map((i) => `${i.path.join('.') || '(根)'} ${i.message}`).join(';')}。请修正后重新调用。`,
    },
  ],
  isError: true,
});

/** 摘掉值为 undefined 的键(工具入参里「没给」与「给了 undefined」要一视同仁)。 */
export function dropUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * 提案回给 agent 的应答。措辞要点:说清**没有生效**且**在等 reviewer** ——
 * 只说「已记录」的话,agent 会在同一条回复里宣称改好了,而屏上的 finding 一个字没动。
 */
export const PROPOSED = (what: string): string =>
  `已把「${what}」作为待确认卡片呈现在讨论里,尚未生效,等 reviewer 采纳。` +
  `请在回复中说明你的判断与依据,不要声称已经改好。`;

const TOOLS: Tool[] = [
  {
    name: MCP_TOOL.reportFinding,
    description:
      '上报一条 code review finding。发现的每个问题都调用一次;锚定到具体文件与行号。',
    inputSchema: {
      type: 'object',
      properties: {
        severity: { type: 'string', enum: ['high', 'medium', 'low'] },
        category: { type: 'string', description: CATEGORY_HINT },
        title: { type: 'string' },
        body: { type: 'string', description: '问题说明与影响' },
        file: { type: 'string', description: '相对仓库根的路径' },
        line: { type: 'number', description: '新侧行号' },
        suggestion: {
          type: 'string',
          description: '可选:给 author 的建议代码,会逐字替换锚定行 —— 须带该行的前导缩进',
        },
      },
      required: ['severity', 'title', 'body', 'file', 'line'],
    },
  },
  {
    name: MCP_TOOL.updateFinding,
    description:
      '更正一条已上报 finding 的可编辑字段(改严重度 / 改写正文 / 换标题 / 调整 suggestion)。' +
      '讨论中一旦认定原来写的不准,就调用它,不必等用户开口 —— 讨论期间它不会立即改动 finding,' +
      '只会在对话里生成一张待确认卡片,由 reviewer 一键采纳。只传要改的字段。' +
      '注意:若结论是「这条根本不成立」,请用 dismiss_finding,不要把剔除理由写进 body。' +
      '改写 body 会作废本轮 resolve_finding 写下的复核说明与原有 suggestion —— 新 body 要自足,' +
      '补丁若仍成立请在同一次调用里一并给出。',
    inputSchema: {
      type: 'object',
      properties: {
        [MCP_ARG.findingId]: { type: 'string', description: 'report_finding 返回的 id' },
        severity: { type: 'string', enum: ['high', 'medium', 'low'] },
        category: { type: ['string', 'null'], description: `${CATEGORY_HINT};传 null 清空分类` },
        title: { type: 'string' },
        body: { type: 'string' },
        suggestion: {
          type: ['string', 'null'],
          description: '建议代码,须带锚定行的前导缩进;传 null 删掉原有 suggestion',
        },
      },
      required: [MCP_ARG.findingId],
    },
  },
  {
    name: MCP_TOOL.dismissFinding,
    description:
      '剔除一条 finding:讨论后认定它不成立(误报 / 前提不存在 / 代码不可达 / 属可接受差异)时调用。' +
      '只写剔除理由,finding 的标题与正文原样保留 —— 不要改用 update_finding 把理由覆盖进 body。' +
      '讨论期间同样只生成待确认卡片,由 reviewer 决定是否采纳。',
    inputSchema: {
      type: 'object',
      properties: {
        [MCP_ARG.findingId]: { type: 'string', description: 'report_finding 返回的 id' },
        reason: {
          type: 'string',
          minLength: 1,
          description:
            '为什么这条不成立。会存为剔除理由并注入下一轮复审,需自足 —— 写清判据(在哪看到、凭什么),不要只写「误报」。',
        },
      },
      required: [MCP_ARG.findingId, 'reason'],
    },
  },
  {
    name: MCP_TOOL.restoreFinding,
    description:
      '恢复一条已被剔除的 finding:讨论后确认它其实成立(剔除依据不完整 / 另有路径可达)时调用。',
    inputSchema: {
      type: 'object',
      properties: {
        [MCP_ARG.findingId]: { type: 'string' },
        reason: { type: 'string', minLength: 1, description: '为什么它其实成立;原剔除理由错在哪。' },
      },
      required: [MCP_ARG.findingId, 'reason'],
    },
  },
  {
    name: MCP_TOOL.resolveFinding,
    description:
      '复审轮次专用:对上一轮的一条 finding 表态 —— 在最新代码里它是否仍然存在。' +
      '复审时给出的每条待确认 finding 都要调用一次;这不是新问题上报,新问题仍走 report_finding。',
    inputSchema: {
      type: 'object',
      properties: {
        [MCP_ARG.findingId]: { type: 'string', description: '复审指令里给出的 finding id' },
        status: {
          type: 'string',
          enum: ['fixed', 'still_present', 'wont_fix'],
          description:
            'fixed=已在最新代码中修复;' +
            'wont_fix=作者已在 PR 上回应说明不改(即使代码原样未变,也选这个,不要选 still_present);' +
            'still_present=代码未修复且作者没有给出不改的理由',
        },
        note: {
          type: 'string',
          minLength: 1,
          description:
            '判定依据。wont_fix 必填,摘录作者的原话;fixed 写清改在哪。' +
            'still_present 必填且必须**自足**:它会原样取代首轮正文发给作者,' +
            '需自带问题是什么、当前代码为何仍不成立,不能只写「仍存在」这类只有对照首轮正文才读得懂的话',
        },
      },
      required: [MCP_ARG.findingId, MCP_ARG.status],
      allOf: [
        {
          if: { properties: { status: { enum: RESOLUTIONS_REQUIRING_NOTE } }, required: ['status'] },
          then: { required: ['note'] },
        },
      ],
    },
  },
  {
    name: MCP_TOOL.writeSummary,
    description:
      '写下本次审核的总结,收尾时调用一次(复审 / 自检轮同样在收尾时重写,整份取代上一次)。' +
      '总结呈现在 Summary 屏供 reviewer 判断(不会自动发给 PR 作者);' +
      'files 是你判断值得人工重点复核的文件 —— 只挑真正需要人眼的,不要把改动文件列表誊一遍。',
    inputSchema: {
      type: 'object',
      properties: {
        body: {
          type: 'string',
          description:
            '总结正文(Markdown)。讲改动做了什么、整体判断、以及最需要作者注意的地方;' +
            '不要罗列已上报的 finding —— 它们在别处逐条呈现。',
        },
        files: {
          type: 'array',
          description:
            `值得人工重点复核的文件,最多 ${SUMMARY_FILES_LIMIT} 条,按重要性排序;没有就给空数组。` +
            '一个文件只给一条(同一路径要说的话合成一句 note,重复路径只有第一条生效)。' +
            '这里放的是**没有变成 finding、但人眼该过一遍**的地方:' +
            '改动面大到难以静态判断、时序 / 并发要靠人推、需要实机或数据验证、外部契约变更影响面未知。',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '相对仓库根的路径,与 diff 里一致' },
              note: { type: 'string', description: '一句话:为什么需要人工看、具体看什么' },
            },
            required: ['path', 'note'],
          },
        },
      },
      required: ['body'],
    },
  },
  {
    name: MCP_TOOL.getDiff,
    description: '获取本次审核的完整 diff。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: MCP_TOOL.getFile,
    description:
      '按相对路径读取被审文件内容(只读)。' +
      '核实某一处时请给 start/end 只取那一段 —— 逐条全文件重读会把上下文顶到 auto-compact,' +
      '而 compact 摘要掉的正是你要用来判断的原文。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        start: { type: 'number', description: '起始行(1 起,含);省略则从头' },
        end: { type: 'number', description: '结束行(含);省略则到尾' },
      },
      required: ['path'],
    },
  },
  {
    name: MCP_TOOL.searchCode,
    description:
      '在被审代码树里做**字面量**搜索(非正则,大小写敏感),返回 file:line 与命中行本体。' +
      '用它核实 finding 里引用的符号、调用点、guard 是否真的存在 —— 拿到行号后用 get_file 取那一段读上下文。' +
      '注意:文本搜索命中不了动态调用、重导出与字符串拼接出来的引用,0 命中不能当作「不存在」的证据。',
    inputSchema: {
      type: 'object',
      properties: {
        [MCP_ARG.query]: { type: 'string', minLength: 1, description: '要搜的字面量原文' },
        path_prefix: { type: 'string', description: '可选:限定在某个目录/路径前缀内搜' },
      },
      required: [MCP_ARG.query],
    },
  },
  {
    name: MCP_TOOL.judgeFinding,
    description:
      '自检轮专用:对一条**已上报**的 finding 下裁决,说明它到底站不站得住。' +
      '这是标注不是动作 —— 不会改动 finding 的严重度或去留(剔除权在 reviewer 手里),' +
      '只把你的判据挂到它旁边给人看。' +
      '调用前必须先用 get_file / search_code 重新取回该 finding 引用的原文:凭印象下的裁决会被拒绝。',
    inputSchema: {
      type: 'object',
      properties: {
        [MCP_ARG.findingId]: { type: 'string', description: '要裁决的 finding id' },
        [MCP_ARG.verdict]: {
          type: 'string',
          enum: ['confirmed', 'refuted', 'cannot_verify'],
          description:
            'confirmed=重读原文后反例仍然成立;' +
            'refuted=不成立(前提不存在 / 已有 guard / 路径不可达 / 属可接受差异);' +
            'cannot_verify=取证不足以判定。**查无实据不等于成立**,拿不准就选它,不要凑成 confirmed',
        },
        note: {
          type: 'string',
          minLength: 1,
          description:
            '判据,必须自足:逐字引用你刚读回的关键行(带 file:line),说明它为什么支持这个裁决。' +
            'refuted 要指出保证这条不成立的那处代码在哪;cannot_verify 要说清缺的是哪一段证据。',
        },
      },
      required: [MCP_ARG.findingId, MCP_ARG.verdict, 'note'],
    },
  },
];

/**
 * 取证记账用的路径口径:只折 `/` `.` `..`,不动反斜杠与首尾空格(避免把不同文件并成一个 key 放松闸门)。
 */
export function evidenceKey(filePath: string): string {
  const segs: string[] = [];
  for (const seg of filePath.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..' && segs.length > 0 && segs[segs.length - 1] !== '..') segs.pop();
    else segs.push(seg);
  }
  return segs.join('/');
}

/** 按 1 起、两端含的行区间截取并保留原始行号。 */
export function sliceLines(text: string, start?: number, end?: number): string {
  if (start == null && end == null) return text;
  const lines = text.split('\n');
  const from = Math.max(1, Math.floor(start ?? 1));
  const to = Math.min(lines.length, Math.floor(end ?? lines.length));
  if (from > lines.length || to < from) {
    return `(请求的行区间 ${from}-${to} 超出文件范围:该文件共 ${lines.length} 行)`;
  }
  return lines
    .slice(from - 1, to)
    .map((l, i) => `${from + i}: ${l}`)
    .join('\n');
}

/** search_code 只在 source 搜得了时声明(见 Source.searchCode 的注释)。 */
export function toolsFor(canSearch: boolean): Tool[] {
  return canSearch ? [...TOOLS] : TOOLS.filter((t) => t.name !== MCP_TOOL.searchCode);
}

/** 搜索结果 → 给模型读的文本(含零命中免责句与截断提示)。 */
export function formatSearchResult(query: string, r: CodeSearchResult): string {
  const head = `search_code "${query}"(字面量,大小写敏感)`;
  if (r.total === 0) {
    return (
      `${head} — 0 命中。\n` +
      '注意:文本搜索命中不了动态调用、重导出、字符串拼接出来的引用,也可能是拼写或大小写不一致。' +
      '不能据此断言该符号不存在、该分支不可达或这段是 dead code。'
    );
  }
  const shown = r.files.reduce((n, f) => n + f.hits.length, 0);
  const capped = r.files.some((f) => f.hasMore) || r.moreFiles;
  const lines = [
    capped ? `${head} — 以下 ${shown} 处(结果已截断,不是全部):` : `${head} — 共 ${shown} 处命中:`,
  ];
  for (const f of r.files) {
    lines.push(`\n${f.path}`);
    for (const h of f.hits) lines.push(`  ${h.line}: ${h.text}`);
    if (f.hasMore) lines.push('  …本文件还有更多命中未展示');
  }
  if (r.moreFiles) lines.push('\n…还有更多文件命中,读到上限就停了,请用 path_prefix 缩小范围');
  return lines.join('\n');
}
