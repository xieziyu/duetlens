/**
 * MCP ingress 与落库校验用的 Zod schema。
 * 与 `src/shared/domain.ts` 拆开，避免将 Zod 运行时拖入 Electron renderer bundle。
 */
import { z } from 'zod';
import {
  FINDING_RESOLUTIONS,
  FINDING_VERDICTS,
  RESOLUTIONS_REQUIRING_NOTE,
  SEVERITIES,
  type SummaryFile,
} from './domain';

export const reportFindingSchema = z.object({
  severity: z.enum(SEVERITIES),
  category: z.string().min(1).optional(),
  title: z.string().min(1),
  body: z.string().default(''),
  file: z.string().min(1),
  line: z.number().int().nonnegative(),
  suggestion: z.string().optional(),
});

/**
 * judge_finding 的 ingress。note 必填且不可空白 —— 判据是裁决的**全部**内容,
 * 一条没有依据的 refuted 与没裁决没有区别,却会在界面上显得像有人查过。
 */
export const judgeFindingSchema = z.object({
  findingId: z.string().min(1),
  verdict: z.enum(FINDING_VERDICTS),
  note: z.string().trim().min(1),
});

/** update_finding:对话打磨后回写,按 findingId 部分更新可编辑字段 */
export const updateFindingSchema = z.object({
  findingId: z.string().min(1),
  severity: z.enum(SEVERITIES).optional(),
  // 同 suggestion:null 是「清空」,缺省才是「不改」—— 合成 undefined 就再也清不掉了
  category: z.string().min(1).nullable().optional(),
  title: z.string().min(1).optional(),
  body: z.string().optional(),
  suggestion: z.string().nullable().optional(),
});

/** dismiss_finding:讨论中 agent 认为该条不成立,给出剔除理由。正文一律不动。 */
export const dismissFindingSchema = z.object({
  findingId: z.string().min(1),
  reason: z.string().min(1),
});

/** restore_finding:讨论中 agent 论证已剔除的那条其实成立,给出恢复原因。 */
export const restoreFindingSchema = z.object({
  findingId: z.string().min(1),
  reason: z.string().min(1),
});

/** resolve_finding:复审轮次里对上一轮 finding 表态「已修复 / 仍存在」 */
export const resolveFindingSchema = z
  .object({
    findingId: z.string().min(1),
    status: z.enum(FINDING_RESOLUTIONS),
    note: z.string().optional(),
  })
  .superRefine((v, ctx) => {
    if (RESOLUTIONS_REQUIRING_NOTE.includes(v.status) && !v.note?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['note'],
        message: `status=${v.status} 必须给出 note`,
      });
    }
  });

/**
 * 一条「值得人工重点看」的文件线索;path 相对仓库根,与 diff 的文件路径同一套,点击即跳。
 * 先 trim 再校验非空:纯空白能过 `min(1)`,而落库前又会被 trim 掉 ——
 * 那样一次全空白的上报会以「成功」之姿把已有总结覆盖成空(同 resolve_finding 的 note)。
 */
export const summaryFileSchema = z.object({
  path: z.string().trim().min(1),
  note: z.string().trim().min(1),
});

/** 同一文件只保留最先给出的那条(agent 按重要性排序),使 path 成为可作 React key 的唯一键。 */
function dedupeByPath(files: readonly SummaryFile[]): SummaryFile[] {
  const byPath = new Map<string, SummaryFile>();
  for (const f of files) if (!byPath.has(f.path)) byPath.set(f.path, f);
  return [...byPath.values()];
}

/**
 * write_summary:审核收尾时 agent 回写总结正文 + 重点关注文件。
 * files 整份取代旧值(每轮重写而非追加),缺省即清空 —— 上一轮的重点不该挂在新一轮的结论上。
 * 一个文件一条:重复路径在此收敛,下游(Summary 列表、提交正文)才不必各自防重。
 */
export const writeSummarySchema = z
  .object({
    body: z.string().trim().min(1),
    files: z.array(summaryFileSchema).default([]),
  })
  .transform((v) => ({ ...v, files: dedupeByPath(v.files) }));
