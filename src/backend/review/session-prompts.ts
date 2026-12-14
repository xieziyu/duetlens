import { isAutoClosedFixed, type Discussion, type Finding, type Message } from '@shared/domain';

/**
 * 本轮自检要裁决哪些 finding。
 * 判据是 `lastSeenRound` 而非 `round`:复审轮里判 still_present 的既有条目仍挂着首报轮次,
 * 按 round 取会漏裁最该证伪的条目。排除已剔除与自动结案。
 */
export function selfCheckRoster(findings: readonly Finding[], round: number): Finding[] {
  return findings.filter(
    (f) => f.lastSeenRound === round && f.triage !== 'dismiss' && !isAutoClosedFixed(f),
  );
}

/** 对抗强度:扫描/复审 turn 之后追加的自检轮指令(先裁决、后补漏,清单内联以免疫 auto-compact)。 */
export function selfCheckPrompt(findings: readonly Finding[]): string {
  const list = findings
    .map((f) => `- ${f.id} · [${f.severity}] ${f.title}(${f.file}:${f.line})`)
    .join('\n');
  return `现在做一轮对抗式自检。**先裁决已报的,再补没报的** —— 顺序别反过来。

## 一、逐条裁决你已上报的 finding

本轮已上报(id · 严重度 · 标题 · 锚点):
${list}

对**每一条**:先用 get_file(带行区间,只取锚点附近那一段)或 search_code 重新读回它引用的原文,
再用 judge_finding 下裁决。默认它是假的 —— 逐条回答:这条成立所必需的前提是什么?
那个前提在代码里由谁保证?找得到保证的那条就不成立。

- confirmed:重读原文后反例仍然站得住,且你能指出具体是哪一行让它成立。
- refuted:前提不存在 / 已有 guard / 路径不可达 / 属可接受差异 —— 指出那处代码在哪。
- cannot_verify:取证不足以判定。**查无实据不等于成立**,拿不准就选它,不要凑成 confirmed。

judge_finding 只是给 reviewer 看的标注,不会改动 finding 的严重度或去留 —— 如实裁决即可,
不必顾虑"判了 refuted 会不会把问题弄没"。

## 二、再补你没报的地方

哪个函数、边界或错误分支你只是扫过、并未真正构造反例去验证?对这些补一次证伪。
发现真实且可复现的新问题才 report_finding,已报过的不要重复;**没找到就不报**,
凑数的猜测比漏报更坏。

## 三、收尾

重新调用一次 write_summary(整份取代扫描时那次),写清自检后的结论。`;
}

/** 追问时重述的历史条数上限;够唤起线程脉络,又不至于把整条对话再喂一遍。 */
const FOLLOWUP_RECAP = 6;

/** 注入追问的 finding 现状快照(正文截断,够对齐口径即可)。 */
const STATE_EXCERPT = 600;

function findingStateBlock(f: Finding): string {
  const body = f.body.trim();
  const lines = [
    `- 当前严重度:${f.severity}${f.category ? ` · ${f.category}` : ''}`,
    `- 当前正文:${body.length > STATE_EXCERPT ? `${body.slice(0, STATE_EXCERPT)}…` : body || '(空)'}`,
  ];
  if (f.triage === 'dismiss')
    lines.push(`- 状态:已剔除${f.dismissReason ? `,理由:${f.dismissReason}` : ''}`);
  return lines.join('\n');
}

const FOLLOWUP_WRITEBACK_RULE = (findingId: string, dismissed: boolean): string =>
  [
    `请直接回答。如果讨论下来你认为这条 finding 该改,不必等我开口,就调用对应工具提出来 ——`,
    `追问期间这些调用**不会**直接改动 finding,只会在对话里生成一张待我确认的卡片:`,
    `- 内容/严重度写得不准 → update_finding(finding_id="${findingId}", 只传要改的字段)`,
    dismissed
      ? `- 它其实成立、不该被剔除 → restore_finding(finding_id="${findingId}", reason=...)`
      : `- 整条不成立(误报 / 前提不存在 / 代码不可达)→ dismiss_finding(finding_id="${findingId}", reason=...),` +
        `理由单独存,标题与正文原样保留 —— 不要用 update_finding 把剔除理由写进 body。`,
    `没有要改的就什么也别调,正常回答即可。`,
  ].join('\n');

function recap(history: readonly Message[]): string {
  if (history.length === 0) return '';
  const lines = history
    .slice(-FOLLOWUP_RECAP)
    .map((m) => `- ${m.role === 'user' ? 'reviewer' : '你'}: ${m.text.trim()}`);
  return `本讨论此前的往来(供你回忆,不必复述):\n${lines.join('\n')}\n\n`;
}

/** 构造追问 prompt:内联 finding 现状快照与近期往来回顾,对齐上下文。 */
export function buildFollowupPrompt(
  discussion: Discussion,
  finding: Finding | null,
  text: string,
  history: readonly Message[],
): string {
  const loc = discussion.file
    ? `${discussion.file}:${discussion.line ?? ''}${discussion.lineEnd ? `-${discussion.lineEnd}` : ''}`
    : '';
  const prior = recap(history);
  if (discussion.kind === 'finding' && finding) {
    return (
      `关于 finding「${finding.title}」(${finding.file}:${finding.line}):\n` +
      `${findingStateBlock(finding)}\n\n` +
      prior +
      `${text}\n\n` +
      FOLLOWUP_WRITEBACK_RULE(finding.id, finding.triage === 'dismiss')
    );
  }
  const head = loc ? `关于 ${loc} 处的代码:\n` : '关于本次改动整体(未锚定到具体代码位置):\n';
  const tail =
    discussion.file && discussion.line != null
      ? `\n\n如果讨论下来这确实是一个该记录的问题,调用 report_finding 提议记一条(锚点用 ${discussion.file}:${discussion.line});` +
        `它同样只生成待我确认的卡片,不会直接落库。`
      : '';
  return `${head}${prior}${text}${tail}`;
}
