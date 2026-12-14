import { EventEmitter } from 'node:events';
import {
  DuetlensMcpServer,
  type McpContentProviders,
  type ProposalOutcome,
  type ProposedFindingChange,
  type ReportedFinding,
  type ReportedFindingResolution,
  type ReportedFindingUpdate,
} from '../mcp/duetlens-mcp-server';
import {
  isAutoClosedFixed,
  MACHINE_TURN_KINDS,
  type Discussion,
  type Finding,
  type FindingProposal,
  type JudgeFindingInput,
  type Message,
  type Review,
  type ReviewIntensity,
  type TurnKind,
  type WriteSummaryInput,
} from '@shared/domain';
import {
  judgeFindingSchema,
  reportFindingSchema,
  resolveFindingSchema,
  updateFindingSchema,
} from '@shared/domain-schemas';
import { findDuplicate, isRestatedFinding } from '@shared/finding-dedupe';
import {
  FOLLOWUP_REPLY_FAILED_CODE,
  MCP_UNDELIVERED_CODE,
  SANDBOX_NOT_APPLIED_CODE,
} from '@shared/ipc';
import { isMcpToolName, MCP_SERVER_NAME } from '@shared/mcp-contract';
import type { AgentErrorKind } from '@shared/agent-events';
import type { AgentEvent, ConversationalAgent } from '../agent/conversational-agent';
import type { ReviewStore } from '../db/review-store';
import { BUILTIN_BASE_INSTRUCTIONS } from '../prompt/review-prompt';
import { DEFAULT_SCAN_PROMPT } from '../prompt/scan-prompt';

/**
 * 一轮机审因 agent 侧 turn 失败而中止。带上归因是为了让上层能落库、让 UI 能给出处置建议 ——
 * 退化成普通 Error 就只剩一句无从追问的红字。
 */
export class AgentTurnError extends Error {
  constructor(
    message: string,
    readonly errorKind: AgentErrorKind,
    /** agent 给的原文(不含我们加的轮次前缀),展开详情里原样呈现 */
    readonly detail: string,
  ) {
    super(message);
    this.name = 'AgentTurnError';
  }
}

/**
 * 追问的问题**已落库并上屏**,失败发生在等 agent 回复那一步。
 *
 * 消息里嵌 {@link FOLLOWUP_REPLY_FAILED_CODE}:Electron IPC 只把 message 串过去、自定义字段一律丢失,
 * renderer 认这一段才分得清「这句话没发出去(该原样重发)」与「发出去了、只是没等到回复
 * (重发就是把同一句说两遍)」。
 */
export class FollowupReplyError extends Error {
  constructor(readonly cause: unknown) {
    super(`${FOLLOWUP_REPLY_FAILED_CODE} ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'FollowupReplyError';
  }
}

/**
 * 会话已被释放(退出 / LRU 逐出 / 删除审核),手上与队里的 turn 一律就地作废。
 * agent 进程都拆了,终局事件不会再来 —— 不兑现就是让调用方与 UI 永远等下去。
 */
export class SessionDisposedError extends Error {
  constructor(message = '会话已释放,无法继续') {
    super(message);
    this.name = 'SessionDisposedError';
  }
}

/**
 * 对抗强度:扫描/复审 turn 之后追加的自检轮指令。
 *
 * 两处刻意的设计,别改回去:
 *
 * 1. **裁决排在补漏之前**。旧版把「审你没报的地方」标成"更重要",于是这一轮的产出压在
 *    recall 上 —— 而 agent 审核的主要失效模式是幻觉 finding(引用一条并不存在的调用路径),
 *    不是漏报。噪声比漏报更毒:它训练人忽略整个审核通道。
 *
 * 2. **判据要求重新取证,而不是"再想一遍"**。同一个 thread 里让模型推翻自己十分钟前的结论,
 *    对抗的是承诺一致性偏差,典型产出是"我复核了一遍,结论仍然成立"。但工具返回值是它没法
 *    对其保持一致的 ground truth —— 被迫重读原文时,编出来的引用会当场塌掉。
 *    硬闸在 MCP 侧(judge_finding 要求本轮取过证),这里只交代规矩。
 *
 * findings 清单**内联注入**而不依赖会话记忆:agent 的 auto-compact 会摘要掉历史,
 * 连 report_finding 回传的 id 都可能被摘走,那时 agent 凭记忆调 judge_finding 会引用错 id。
 * 清单内联后这一轮对 compact 免疫 —— 判据来自 prompt,证据来自本轮工具调用。
 */
/**
 * 本轮自检要裁决哪些 finding。
 *
 * 判据是 `lastSeenRound` 而非 `round`(首报轮次):复审轮里 agent 用 `resolve_finding` 判
 * still_present 的既有条目仍挂着首报轮次,按 round 取就一条都选不中 —— 于是复审轮要么整轮
 * 跳过自检,要么只裁本轮新报的那几条。而「仍存在」恰恰是最该被证伪的结论:它决定要不要给
 * 作者追发一条评论。
 *
 * 排除已剔除与自动结案的:前者 reviewer 已经判过,后者本轮已认定修好,都没有可裁的东西。
 */
export function selfCheckRoster(findings: readonly Finding[], round: number): Finding[] {
  return findings.filter(
    (f) => f.lastSeenRound === round && f.triage !== 'dismiss' && !isAutoClosedFixed(f),
  );
}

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

/**
 * 一个 turn 的「提案而非落库」上下文。收集篮由**调用方**持有:同一线程可以并发追问,
 * 记在 session 上会被后一条清掉,提案就再也挂不上产生它的那句回复。
 */
interface ProposeContext {
  discussionId: string;
  collected: string[];
}

type TurnOutcome =
  | { kind: 'ok'; reply: string }
  | { kind: 'stopped' }
  | { kind: 'failed'; error: string; errorKind: AgentErrorKind };

/**
 * delta 的合流窗口。逐 token 外发是几百条 IPC 换同一屏文字,而 50ms 的滞后在屏上看不出来;
 * 合流只作用于**外发**,{@link TurnWaiter.reply} 仍逐条累加 —— 落库文本与叫停取证都依赖它逐字为真。
 */
const STREAM_FLUSH_MS = 50;

/**
 * 一条追问的流式回执。生命周期与那一问的 turn 同宽:起跑、逐段出字、收尾各发一次事件,
 * renderer 据此把「排队中 / 在跑 / 已中断」画成同一个气泡的三个阶段。
 *
 * 收尾**必须先把残余 delta 吐净**:留在缓冲里的那截会排在落库消息之后到达,
 * 于是一条已经定稿的回复旁边又冒出半句在途文本。
 */
class ReplyStream {
  private pending = '';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private turnId = '';
  private ended = false;

  constructor(
    private readonly discussionId: string,
    private readonly emit: <K extends keyof ReviewSessionEvents>(
      event: K,
      payload: ReviewSessionEvents[K],
    ) => void,
  ) {}

  /**
   * 这一问出队了(此前一直排在扫描/前一问后面)。**报在出队那一刻,不等 turn/start 应答** ——
   * 那一个来回里到达的工具事件找不到归属,会被记进机审动作流(顶高「改动文件已读 N/M」),
   * 而这一问的取证行反倒空着。turnId 此刻还不知道,由 {@link identify} 稍后补。
   */
  started(): void {
    if (this.ended) return;
    this.emit('reply-started', { discussionId: this.discussionId });
  }

  /** turn/start 应答到手;此后的 delta 与收尾都带得上 id。 */
  identify(turnId: string): void {
    this.turnId = turnId;
  }

  delta(text: string): void {
    if (this.ended || !text) return;
    this.pending += text;
    this.timer ??= setTimeout(() => this.flush(), STREAM_FLUSH_MS);
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.pending) return;
    const text = this.pending;
    this.pending = '';
    this.emit('reply-delta', { discussionId: this.discussionId, turnId: this.turnId, text });
  }

  /** 幂等:失败路径会经就地判定与外层 catch 各走一次。 */
  end(outcome: 'ok' | 'failed' | 'stopped'): void {
    if (this.ended) return;
    this.flush();
    this.ended = true;
    this.emit('reply-ended', { discussionId: this.discussionId, turnId: this.turnId, outcome });
  }
}

/**
 * 一个 turn 是为谁跑的。**叫停只作用于机审那几个** —— 追问 turn 也要等终局、
 * 也登记在 {@link ReviewSession.stopTargets} 里,但它是用户刚问出去的那句话,不该被
 * 「停止机审」顺手打断(扫描自然收尾后,队里的追问紧接着就开跑)。
 */
// TurnKind 现在是领域枚举(要落库进 finding 的来源列),定义在 shared/domain。

/** turn 的终局:agent 侧的完成/失败,或我们主动叫停/释放会话。 */
type TurnEnd =
  | Extract<AgentEvent, { kind: 'turn-completed' | 'turn-failed' }>
  | { kind: 'stopped' }
  | { kind: 'disposed' };

/**
 * 一次 turn 的终局等待。turnId 要到 turn/start 应答回来才知道,而终局事件可能更早到
 * (stub / 极快的 turn 都会),故 identify 之前先扣住,认领后再比对。
 */
interface TurnWaiter {
  end: Promise<TurnEnd>;
  /** 本次 turn 的 id 到手;空串表示 agent 没给,退回「来什么认什么」。 */
  identify: (turnId: string) => void;
  /** 本次 turn 已收到的回复文本(只含属于它的 delta)。 */
  reply: () => string;
  /** 不再需要这次等待(如 turn 根本没起来),拆掉订阅。 */
  cancel: () => void;
}

/**
 * 一次叫停能作用到的等待。叫停是**针对当时正在跑的那个 turn** 的,
 * 故由 {@link ReviewSession.stopScan} 取快照逐个通知,而不是置一个全局旗子。
 */
interface StopTarget {
  /** 这次等待是为谁跑的;「停止机审」只挑机审那几档下手 */
  kind: TurnKind;
  /** 追问轮所属的讨论;{@link ReviewSession.stopReply} 按它点名,机审轮为空 */
  discussionId?: string;
  /**
   * 要打断的那个 turn。**两种「没有」必须分开**,处置相反:
   *   `undefined` —— turn/start 应答还没回来,稍等就有;
   *   `''` —— 应答回来了但没带 id(协议漂移时的降级,见 {@link ConversationalAgent.sendMessage}),等下去也不会有。
   */
  turnId: () => string | undefined;
  /** 打断已发出、结果未知:此后到达的终局先扣住,等 gate 出结果再定性 */
  begin: (gate: Promise<void>) => void;
  /** 打断成功:本次等待就地按「已停止」收尾,不再等 agent 的终局 */
  stop: () => void;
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

/**
 * 追问轮的回写口径。与旧版相反 —— 旧版要求「除非我明确说回写,否则别动」,
 * 于是 agent 每次都以「按规则我不回写」收尾,一件本可以一键完成的事要人再说一遍。
 * 现在这些工具在追问轮不落库,只生成待确认卡片,所以让它想到就提,由 reviewer 点。
 */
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

/** 把一条 discussion 的既往往来压成一段可注入的回顾;无历史返回空串。 */
function recap(history: readonly Message[]): string {
  if (history.length === 0) return '';
  const lines = history
    .slice(-FOLLOWUP_RECAP)
    .map((m) => `- ${m.role === 'user' ? 'reviewer' : '你'}: ${m.text.trim()}`);
  return `本讨论此前的往来(供你回忆,不必复述):\n${lines.join('\n')}\n\n`;
}

export interface StartReviewOptions {
  cwd: string;
  providers: McpContentProviders;
  baseInstructions?: string;
  scanPrompt?: string;
  /** 用户指定的模型(空/缺省 = agent 自己的默认) */
  model?: string | null;
  /** 推理强度(缺省由 agent 定) */
  reasoningEffort?: string | null;
  /** 审核强度;对抗档在扫描 turn 后追加一轮自检 */
  intensity?: ReviewIntensity;
  /** 本次扫描属于第几轮;传入则把新建的 agent 会话记到该轮次上 */
  round?: number;
}

/**
 * ReviewSession 对外事件面的单一来源:事件名 → 载荷。
 * emit/on 都按此收敛,且 ReviewManager 的转发表是 `keyof` 映射 ——
 * 在这里加一条事件而忘了转发给 renderer,编译期就会报错(见 review-manager 的 SESSION_FORWARDERS)。
 */
export interface ReviewSessionEvents {
  /** review 记录本身有更新(如回填实际生效的模型) */
  review: Review;
  /** 已落库的 finding */
  finding: Finding;
  /** finding 的承载 discussion(与 finding 同事务建出,须成对外发) */
  discussion: Discussion;
  /** 已落库的对话消息(user/agent) */
  message: Message;
  /**
   * 归一后的 agent 流事件。**`message-delta` 除外** —— 它没有讨论归属,
   * renderer 拿它无从落笔;追问的正文走 `reply-delta`,机审轮的回复文本本就只用于收轮。
   */
  'agent-event': AgentEvent;
  /**
   * 这一问出队开跑了(此前一直排在扫描/前一问后面)。**不带 turnId** ——
   * 它报的是出队那一刻,而 id 要到 turn/start 应答才有(见 {@link ReplyStream.started})。
   */
  'reply-started': { discussionId: string };
  /** 追问回复的流式增量(已按 {@link STREAM_FLUSH_MS} 合流) */
  'reply-delta': { discussionId: string; turnId: string; text: string };
  /** 追问 turn 收尾;`ok` 表示正文已作为 message 落库并外发 */
  'reply-ended': { discussionId: string; turnId: string; outcome: 'ok' | 'failed' | 'stopped' };
  /** 讨论里 agent 提出的待确认回写提案(新建 / 挂上消息后重发) */
  'finding-proposal': FindingProposal;
  /** 对抗档跳过了自检轮。档位承诺了这一轮,不跑就得说为什么,否则看起来像功能坏了。 */
  'selfcheck-skipped': { reason: 'no-findings' };
  status: 'scanning' | 'reviewing' | 'completed' | 'failed';
}

/**
 * 一次 review 的编排层:把 ConversationalAgent + 自建 MCP + 持久化串起来。
 * findings 经 MCP report_finding 落库(权威),并归一成领域事件外发给 IPC/UI。
 * 事件面见 {@link ReviewSessionEvents}。
 */
export class ReviewSession {
  /** 组合而非继承 EventEmitter:对外只暴露收窄过的 on/off,emit 留在类内。 */
  private readonly events = new EventEmitter();
  private mcp?: DuetlensMcpServer;
  private unsubscribe?: () => void;
  private conversationId?: string;
  /** 串行化 turn:单会话内 turn 不并发(接口约定),续问排在扫描/前一轮之后。 */
  private turnChain: Promise<unknown> = Promise.resolve();
  /** reviewer 已叫停本轮机审(见 {@link stopScan});收轮时据此记 stopped 而非 done。 */
  private stopped = false;
  /**
   * 正在等终局的那些 turn。叫停只作用于**当下这一批** —— 停完还能继续追问,
   * 后起的 turn 必须按自己的真实终局收尾,不能被一个 session 级的旗子一路判成「已停止」。
   */
  private readonly stopTargets = new Set<StopTarget>();
  /**
   * 会话已释放({@link dispose})。此后新起与排队中的 turn 一律就地作废,
   * 不再去等一个已经没有进程能发出的终局。
   */
  private disposed = false;
  /**
   * 正在等终局的那些 turn 的作废钩子。释放会话时逐个兑现 —— 只 reject 建会话闸门是不够的:
   * 闸门早已放行,等在 awaitTurnEnd 上的追问不会因此醒来。
   */
  private readonly liveWaiters = new Set<() => void>();
  /**
   * 在途活动数:建/续会话与每个 turn 各占一份。>0 = 拆掉这个会话会打断 agent 手上的活,
   * 见 {@link isBusy}。只数 turn 是不够的 —— 会话已入表、MCP 与 agent 会话还在建的那段
   * 同样拆不得,那时被逐出只会让这次审核以一句莫名其妙的失败收场。
   */
  private inFlight = 0;
  /**
   * agent 会话建起来之前的闸门。追问可以早于建会话到达(Discussion 栏空态明说「不必等」),
   * 那一问必须排在建会话之后跑 —— 就地回绝的话,用户按下发送就什么都不剩:输入框已清空,
   * 消息还没落库,界面上只留一条空讨论。会话建不起来 / 被释放时以原因兑现,免得永远干等。
   */
  private readonly conversationReady: Promise<void>;
  private openConversation!: () => void;
  private failConversation!: (reason: unknown) => void;
  /**
   * 正在跑的那个 turn 的提案上下文;非空即表示写 finding 的工具应转成提案。
   * 只在 {@link runTurn} 的队列内部设置与清除 —— turn 是串行的,故同一时刻至多一个。
   */
  private proposeCtx: ProposeContext | null = null;
  /**
   * 正在跑的那个 turn 的类型。落库 finding 时要记下它出自哪一类 turn ——
   * 没有这一列,自检轮补报的条目与首扫的混在一起,「补报的最终被剔除多少」根本问不出来。
   */
  private turnKind: TurnKind = 'scan';

  constructor(
    private readonly reviewId: string,
    private readonly store: ReviewStore,
    private readonly agent: ConversationalAgent,
  ) {
    this.conversationReady = new Promise<void>((resolve, reject) => {
      this.openConversation = resolve;
      this.failConversation = reject;
    });
    // 没有追问在等时也可能被 reject(会话释放),挂个空 handler 免得成为进程级 unhandledRejection
    this.conversationReady.catch(() => undefined);
  }

  /** 订阅会话事件(事件面见 {@link ReviewSessionEvents});事件名与载荷由事件表收敛。 */
  on<K extends keyof ReviewSessionEvents>(
    event: K,
    listener: (payload: ReviewSessionEvents[K]) => void,
  ): this {
    this.events.on(event, listener);
    return this;
  }

  off<K extends keyof ReviewSessionEvents>(
    event: K,
    listener: (payload: ReviewSessionEvents[K]) => void,
  ): this {
    this.events.off(event, listener);
    return this;
  }

  /** 只有会话自身发事件;外部只能订阅。 */
  private emit<K extends keyof ReviewSessionEvents>(
    event: K,
    payload: ReviewSessionEvents[K],
  ): void {
    this.events.emit(event, payload);
  }

  /**
   * 起一个新的 agent 会话 + 注入 + 跑一轮机审;resolve 于该 turn 完成。
   * 首轮与每次重跑都走这里 —— 复审不复用上一轮会话,靠 scanPrompt 把上下文结构化带过来
   * (复用会话会让新旧 diff 的行号在同一上下文里互相污染)。
   */
  start(opts: StartReviewOptions): Promise<Finding[]> {
    return this.gated(() => this.track(() => this.runStart(opts)));
  }

  private async runStart(opts: StartReviewOptions): Promise<Finding[]> {
    const mcpUrl = await this.setupMcp(opts.providers);

    const handle = await this.agent.startConversation({
      cwd: opts.cwd,
      mcpUrl,
      mcpToken: this.mcp!.token,
      baseInstructions: opts.baseInstructions ?? BUILTIN_BASE_INSTRUCTIONS,
      model: opts.model,
      reasoningEffort: opts.reasoningEffort,
    });
    this.conversationId = handle.conversationId;
    this.openConversation();
    this.store.setAgentSessionId(this.reviewId, handle.conversationId);
    if (opts.round) this.store.setRoundThreadId(this.reviewId, opts.round, handle.conversationId);
    this.recordModel(handle.model);
    this.setStatus('scanning');

    const outcome = await this.runTurn('scan', opts.scanPrompt ?? DEFAULT_SCAN_PROMPT);
    if (outcome.kind === 'failed') {
      this.setStatus('failed');
      const label = opts.round && opts.round > 1 ? `第 ${opts.round} 轮复审` : '首轮扫描';
      throw new AgentTurnError(`${label}失败: ${outcome.error}`, outcome.errorKind, outcome.error);
    }
    // 对抗档:同一 thread 追加一轮自检。已有扫描结论,自检失败不推翻本轮 —— 吞掉错误保留成果。
    // 叫停是"到此为止",自检轮当然也不再跑;扫描 turn 恰好抢在打断前跑完也照样算叫停。
    if (outcome.kind === 'ok' && !this.stopped && opts.intensity === 'adversarial') {
      const round = this.currentRound();
      const pending = selfCheckRoster(this.store.listFindings(this.reviewId), round);
      // 真的一条待裁的都没有才跳过。裁决腿无事可裁,补漏腿则是「第二眼硬找茬」的经典失效场景 ——
      // 对着干净代码再审一遍,产出的恰好是这个档位最想消灭的凑数 finding。
      //
      // 跳过必须留痕:档位文案承诺了「扫描后再自检一轮」,静默跳过在用户眼里就是功能坏了。
      if (pending.length === 0) this.emit('selfcheck-skipped', { reason: 'no-findings' });
      else await this.runTurn('selfcheck', selfCheckPrompt(pending));
    }
    // 跑完的父状态**不在这里写**:它与「收轮次」是两次写库,而收尾路径是先收轮次后写状态。
    // 两边写序相反的话,崩在中间会留下「轮次还 scanning、父记录已完成」—— 冷启动就再也分不清
    // 这一轮是跑完了还是被人叫停。故交给 ReviewManager.launch 在收轮之后统一写。
    return this.store.listFindings(this.reviewId);
  }

  /**
   * 续接已存在的 review 会话(app 重启后):按落库的 agentSessionId 从磁盘恢复 agent 会话,
   * 重新注入 MCP,不重跑扫描。之后即可 sendMessage 追问。返回已落库的 findings。
   */
  resume(opts: StartReviewOptions): Promise<Finding[]> {
    return this.gated(() => this.track(() => this.runResume(opts)));
  }

  private async runResume(opts: StartReviewOptions): Promise<Finding[]> {
    const review = this.store.getReview(this.reviewId);
    const threadId = review?.agentSessionId;
    if (!threadId) throw new Error('该 review 无 agent 会话,无法续接');

    const mcpUrl = await this.setupMcp(opts.providers);
    const handle = await this.agent.resumeConversation({
      conversationId: threadId,
      cwd: opts.cwd,
      mcpUrl,
      mcpToken: this.mcp!.token,
      baseInstructions: opts.baseInstructions ?? BUILTIN_BASE_INSTRUCTIONS,
      model: opts.model,
      reasoningEffort: opts.reasoningEffort,
    });
    this.conversationId = handle.conversationId;
    this.openConversation();
    this.recordModel(handle.model);
    return this.store.listFindings(this.reviewId);
  }

  /**
   * 回填 agent 侧实际生效的模型:用户可以不指定模型(走账号默认),
   * 那时只有起会话的应答里带着真名,不落库 UI 就永远只能显示「codex」。
   */
  private recordModel(model: string | undefined): void {
    if (!model) return;
    const review = this.store.getReview(this.reviewId);
    if (!review || review.model === model) return;
    this.store.setReviewModel(this.reviewId, model);
    const updated = this.store.getReview(this.reviewId);
    if (updated) this.emit('review', updated);
  }

  /**
   * 就某条 discussion 向 agent 追问:落库用户消息 → 带上下文续一轮 → 落库 agent 回复。
   * 复用同一 agent 会话(全局视野);轮次串行,不与扫描/前一轮并发。
   */
  async sendMessage(discussionId: string, text: string): Promise<Message> {
    await this.conversationReady; // 会话还在建就排在它后面,别把这一问丢掉
    // 等闸门期间会话可能已被拆掉。抢在落库之前回绝,这一问才算「没发出去」——
    // composer 留着原文,重发时管理层会续接一个新会话。
    if (this.disposed) throw new SessionDisposedError('会话已释放,无法追问');
    const discussion = this.store.getDiscussion(discussionId);
    if (!discussion) throw new Error(`discussion 不存在: ${discussionId}`);
    // 只认本 review 名下的线程:串号的话,消息会写进上一条 review 的 discussion,
    // 却由本 review 的 agent 会话作答,两边数据都被污染。
    if (discussion.reviewId !== this.reviewId)
      throw new Error(`discussion 不属于本次审核: ${discussionId}`);

    // 历史要在落库新消息之前取,否则本次追问会被重复叙述一遍
    const history = this.store.listMessages(discussionId);
    const userMsg = this.store.addMessage(discussionId, 'user', text);
    this.emit('message', userMsg);

    // 过了这一行,问题已经落库并推给了 UI:此后再失败都是「没等到回复」,不是「没发出去」。
    // 两者对用户的下一步截然相反,故换上识别串(见 FollowupReplyError)。
    // 本轮提案的收集篮由调用方持有并原样传进 turn:同一线程可以有多条追问并发,
    // 记在 session 上的话,后一条会把前一条的篮子清掉,提案就再也挂不上那句回复。
    const collected: string[] = [];
    // 在途状态由它外发(排队 → 起跑 → 逐段出字 → 收尾)。与 collected 同理由挂在调用方:
    // 同一线程可以有多条追问,记在 session 上会被后一条顶掉。
    const stream = new ReplyStream(discussionId, (event, payload) => this.emit(event, payload));
    try {
      const outcome = await this.runTurn(
        'followup',
        this.buildFollowupPrompt(discussion, text, history),
        { discussionId, collected },
        stream,
      );
      if (outcome.kind === 'failed') {
        stream.end('failed');
        throw new AgentTurnError(`追问失败: ${outcome.error}`, outcome.errorKind, outcome.error);
      }
      if (outcome.kind === 'stopped') {
        stream.end('stopped');
        return userMsg;
      }

      const reply = outcome.reply.trim();
      // 残余 delta 必须赶在落库消息之前吐净,否则它会排在定稿的回复后面到达
      stream.flush();
      if (!reply) {
        stream.end('ok');
        return userMsg;
      }
      const agentMsg = this.store.addMessage(discussionId, 'agent', reply);
      this.emit('message', agentMsg);
      this.bindProposals(collected, agentMsg.id);
      stream.end('ok');
      return agentMsg;
    } catch (e) {
      stream.end('failed'); // 幂等:上面已定性过的那条不会重复外发
      throw new FollowupReplyError(e);
    }
  }

  /**
   * 把本轮的提案挂到刚落库的那条 agent 回复上,并重发一次事件让 UI 归位。
   * 提案先于回复文本产生(工具调用在前、回复在 turn 收尾才落库),不回挂就会排在解释它的那句话上面。
   */
  private bindProposals(ids: readonly string[], messageId: string): void {
    if (ids.length === 0) return;
    this.store.attachProposalsToMessage(ids, messageId);
    for (const id of ids) {
      const p = this.store.getProposal(id);
      if (p) this.emit('finding-proposal', p);
    }
  }

  /**
   * reviewer 中途叫停本轮机审:打断 agent 当前 turn,已上报的 findings 一条不丢,
   * review 直接进入人工审核阶段。
   *
   * 打断成功后**不再等** agent 为这个 turn 发终局 —— 那条事件不保证会来,
   * 干等就会把这一轮永远挂在「扫描中」;就地兑现等待钩子收轮。
   * 边界行为(打断在途收到终局 / 打断失败 / 终局迟到)见 scripts/spike-stop-scan.ts。
   */
  async stopScan(): Promise<void> {
    if (this.stopped) return;
    const conversationId = this.conversationId;
    if (!conversationId) throw new Error('会话尚未建立,无法停止');

    // 打断的应答与 turn 终局是两条各走各的消息,谁先到都不一定。闸门必须**先于**打断挂上:
    // 在途期间到达的终局一律先扣住,由打断的成败来定性 —— 成了算「已停止」,
    // 没成就还它本来的面目(那一轮确实是自己挂的/跑完的),别让两边各说一套。
    // 快照也要在此刻取:被叫停的是**现在**在跑的那个 turn,之后新起的追问与这次叫停无关。
    // 只挑机审那几个 turn(扫描与自检)。追问 turn 同样登记在这里,但扫描自然收尾后队里的
    // 追问会紧接着开跑 —— 不筛掉的话「停止机审」会把用户刚问出去的那句话打断,还把整轮记成已停止。
    const targets = [...this.stopTargets].filter((t) => MACHINE_TURN_KINDS.includes(t.kind));
    // 打断点名到 turn,故快照要连 turnId 一起取。一个能打断的都没有时分三种,处置各不同:
    //   - 一个 target 都没有:轮次正卡在两个 turn 之间(如对抗档扫描轮与自检轮),
    //     没有在跑的 turn 可打断 —— 直接算停下,后面那个 turn 由 stopped 旗子拦住。
    //   - id 还没到手:turn/start 应答在途,这一轮**确实在跑**。谎称已停止的话
    //     agent 会继续跑到底、继续烧 token,故如实抛回让用户重按 —— 重按一下就好了。
    //   - agent 压根不给 id:等下去也不会有。同样的「稍等再停」会把用户卡在一个
    //     永远不成立的重试里,所以要说的是「这一轮停不下来」。
    const live = targets.map((t) => ({ t, turnId: t.turnId() }));
    if (live.length > 0 && !live.some((x) => x.turnId))
      throw new Error(
        live.some((x) => x.turnId === undefined)
          ? '本轮刚发出去,还没拿到可打断的 turn id,请稍等一下再停'
          : 'agent 没有给出 turn id,这一轮打断不了,停不下来',
      );

    await this.interruptTurns(
      conversationId,
      targets,
      live.map((x) => x.turnId),
      () => {
        this.stopped = true;
      },
    );
  }

  /**
   * 叫停某条讨论正在跑的那一问。打断时序与 {@link stopScan} 同一套(闸门先挂、点名打断、
   * 成功后就地收轮),但**不置 session 级的 stopped 旗子** —— 那面旗子的语义是
   * 「本轮机审到此为止」,拿它停一句追问会顺带掐掉排在后面的自检轮。
   *
   * 只停**已经起跑**的那一问。还排在队里的没有 turn 可打断,UI 也因此只在起跑后才给这枚按钮。
   */
  async stopReply(discussionId: string): Promise<void> {
    const conversationId = this.conversationId;
    if (!conversationId) throw new Error('会话尚未建立,无法停止');
    const targets = [...this.stopTargets].filter(
      (t) => t.kind === 'followup' && t.discussionId === discussionId,
    );
    if (targets.length === 0) throw new Error('这一问没有在跑的轮次,停不下来');
    // 与 stopScan 同判据:id 未到手是「稍等再停」,agent 压根不给 id 是「停不下来」
    const live = targets.map((t) => t.turnId());
    if (!live.some(Boolean))
      throw new Error(
        live.some((id) => id === undefined)
          ? '这一问刚发出去,还没拿到可打断的 turn id,请稍等一下再停'
          : 'agent 没有给出 turn id,这一问打断不了',
      );
    await this.interruptTurns(conversationId, targets, live);
  }

  /**
   * 打断一批在跑的 turn:闸门先挂 → 逐个 interrupt → 成功后就地收轮。
   * 闸门必须**先于**打断挂上,期间到达的终局才扣得住(成败定性见 {@link stopScan})。
   */
  private async interruptTurns(
    conversationId: string,
    targets: readonly StopTarget[],
    turnIds: readonly (string | undefined)[],
    onInterrupted?: () => void,
  ): Promise<void> {
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    for (const t of targets) t.begin(gate);
    try {
      for (const turnId of turnIds) if (turnId) await this.agent.interrupt(conversationId, turnId);
      onInterrupted?.();
      for (const t of targets) t.stop();
    } finally {
      openGate(); // 没停成的话,扣住的终局在这里还原本色
    }
  }

  /** 本轮机审是否被 reviewer 叫停(收轮时据此记 stopped 而非 done)。 */
  isStopped(): boolean {
    return this.stopped;
  }

  /**
   * agent 会话是否真的建起来过。**没建起来的会话是死的**:追问会被闸门挡下,
   * 而它照样占着 agent 子进程、MCP server 与一个 live 名额,故建会话失败时要就地拆掉。
   */
  isOpen(): boolean {
    return this.conversationId !== undefined;
  }

  /**
   * agent 手上是否有活:建/续会话中,或有在跑的 turn。并发上限逐出会话时据此避让 ——
   * 拆掉忙碌会话等于凭空打断别人的机审,那一轮只会以一句莫名其妙的失败收场。
   */
  isBusy(): boolean {
    return this.inFlight > 0;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    // 排在闸门后的追问跟着这个会话一起完:不兑现的话它们会一直等一个再也不会来的 agent 会话
    this.failConversation(new SessionDisposedError('会话已释放,无法追问'));
    // 会话已经建起来的那批更要管:闸门早放行了,正在等终局的 turn 只能由这里终结。
    // 快照迭代 —— 兑现会顺手把自己从表里摘掉。
    for (const abort of [...this.liveWaiters]) abort();
    this.unsubscribe?.();
    this.agent.dispose();
    await this.mcp?.close();
  }

  /** 建自建 MCP(finding 上报/回写落库)+ 订阅 agent 流事件外发;返回注入用的 HTTP 端点。 */
  private async setupMcp(providers: McpContentProviders): Promise<string> {
    this.mcp = new DuetlensMcpServer(providers);
    this.mcp.on('finding', (raw: ReportedFinding) => {
      const parsed = reportFindingSchema.safeParse(raw);
      if (!parsed.success) return; // 非法上报忽略;后续可回错误内容给 agent
      if (this.absorbDuplicate(parsed.data)) return;
      // 用 MCP 生成的 id 落库,使 agent 侧 id 与存储 id 一致(update_finding 可定位)
      const finding = this.store.addFinding(this.reviewId, parsed.data, 'agent', raw.id, this.turnKind);
      // 承载 discussion 与 finding 同事务建出;不一并外发的话,本轮会话内 Discussion 栏拿不到它,
      // 要等下次进 review 全量拉取才出现。先发 discussion 再发 finding,保证卡片可点即可用。
      const discussion = this.store.getDiscussion(finding.discussionId);
      if (discussion) this.emit('discussion', discussion);
      this.emit('finding', finding);
    });
    // 裁决只落那三列(见 ReviewStore.setFindingVerdict):不动 severity、不动 triage ——
    // 机器降档等于软剔除,而剔除权只在 reviewer 手里。
    this.mcp.on('finding-verdict', (raw: JudgeFindingInput) => {
      const parsed = judgeFindingSchema.safeParse(raw);
      if (!parsed.success) return;
      // 纵深:MCP 侧的 findingFile 已限定本 review,这里再挡一次 —— setFindingVerdict 按 id 全局写,
      // 一旦上游哪天松了,越权写入不会有任何声响。
      const target = this.store.getFinding(parsed.data.findingId);
      if (!target || target.reviewId !== this.reviewId) return;
      const updated = this.store.setFindingVerdict(
        parsed.data.findingId,
        parsed.data.verdict,
        parsed.data.note,
        this.turnKind,
      );
      if (updated) this.emit('finding', updated);
    });
    this.mcp.on('finding-update', (raw: ReportedFindingUpdate) => {
      const parsed = updateFindingSchema.safeParse(raw);
      if (!parsed.success) return;
      const updated = this.store.updateFinding(parsed.data);
      if (updated) this.emit('finding', updated); // 复用 finding 事件;renderer upsert
    });
    // outcome 由本处就地填(emit 同步),让 MCP 侧按真实受理结果作答 —— 丢弃却回「已呈现」的话,
    // agent 会照此向 reviewer 复述,而界面上没有那张卡。
    this.mcp.on('finding-proposal', (raw: ProposedFindingChange, outcome: ProposalOutcome) => {
      const ctx = this.proposeCtx;
      if (!ctx) return; // 没有讨论上下文的提案无处呈现(理论上不会到:propose 模式只在追问轮开)
      const finding = raw.findingId ? this.store.getFinding(raw.findingId) : null;
      // 只认本 review 名下的 id,防 agent 编造 / 串号提到别处(同 finding-resolution)
      if (raw.kind !== 'create' && (!finding || finding.reviewId !== this.reviewId)) {
        outcome.reason = `finding_id 在本次审核里不存在: ${raw.findingId ?? '(空)'}`;
        return;
      }
      const proposal = this.store.addProposal({
        reviewId: this.reviewId,
        discussionId: ctx.discussionId,
        findingId: finding?.id ?? null,
        kind: raw.kind,
        patch: raw.patch,
        baseUpdatedAt: finding?.updatedAt ?? null,
      });
      ctx.collected.push(proposal.id);
      outcome.accepted = true;
      this.emit('finding-proposal', proposal);
    });
    this.mcp.on('finding-resolution', (raw: ReportedFindingResolution) => {
      const parsed = resolveFindingSchema.safeParse(raw);
      if (!parsed.success) return;
      const { findingId, status, note } = parsed.data;
      // 只认本 review 名下的 id,防 agent 编造 / 串号写到别处
      const existing = this.store.getFinding(findingId);
      if (!existing || existing.reviewId !== this.reviewId) return;
      this.store.setFindingResolution(findingId, this.currentRound(), status, note);
      const updated = this.store.getFinding(findingId);
      if (updated) this.emit('finding', updated);
    });
    this.mcp.on('summary', (raw: WriteSummaryInput) => {
      // raw 是 writeSummarySchema 的产物:已 trim、已按 path 去重,落库不再二次加工
      this.store.writeAgentSummary(this.reviewId, raw.body, raw.files);
      const review = this.store.getReview(this.reviewId);
      if (review) this.emit('review', review);
    });
    const mcpUrl = await this.mcp.listen();
    // delta 不进这条转发:它没有讨论归属,renderer 拿它无从落笔,而逐 token 过 IPC
    // 是几百条消息白流经整条链路(含完成通知)。追问的正文走 reply-delta,机审轮的回复
    // 文本只用于收轮、本就不上屏。
    this.unsubscribe = this.agent.streamEvents((e) => {
      if (e.kind !== 'message-delta') this.emit('agent-event', e);
    });
    return mcpUrl;
  }

  private currentRound(): number {
    return this.store.getReview(this.reviewId)?.currentRound ?? 1;
  }

  /**
   * 重复上报的兜底吸收(prompt 是软约束,这里是硬约束)。
   * 命中 reviewer 剔除项 → 抑制、只计数不落库;命中保留中的项 → 等价于 agent 表态「仍存在」;
   * 命中「复核已修复」自动结案的项 → 恢复保留而不是继续抑制(回归 / agent 自我推翻)。
   * 返回 true 表示该上报已被吸收,不应新建 finding。
   */
  private absorbDuplicate(candidate: { file: string; line: number; title: string }): boolean {
    const dup = findDuplicate(candidate, this.store.listFindings(this.reviewId));
    if (!dup) return false;
    const round = this.currentRound();
    if (isAutoClosedFixed(dup)) {
      // 本次扫描里刚判过 fixed、而这条上报又不是把它换个说法重述一遍 —— 那是同一处代码上的
      // **另一个**问题(dedupe 只看文件、行距与标题相似度,分不开这两者)。按新问题落库,别把
      // 结案翻回来、顺带把这条上报吞掉(它才是本轮真正的新增)。
      //
      // 反过来,标题几乎一致的重报是 agent 自我推翻(对抗档的自检轮就专干这个),按下面的
      // 「仍存在」纠正回原条目 —— 否则旧条目挂着已修复、旁边再立一条同名的仍存在。
      //
      // 「本次扫描」不能只看轮次号:失败轮重试沿用原轮号(startRound 覆盖同一行,并把 startedAt
      // 刷到重开时刻),上一次尝试判下的 fixed 还留在库里。以轮次的 startedAt 划界 —— 落在它之前
      // 的表态出自上一次尝试,这一次没表过态,那就照回归处理。
      const attemptFrom = this.store.getRound(this.reviewId, round)?.startedAt ?? 0;
      const closedThisAttempt = dup.lastSeenRound === round && dup.updatedAt >= attemptFrom;
      if (closedThisAttempt && !isRestatedFinding(candidate, dup)) return false;
      // 自动结案不是 reviewer 的判断,不能拿它当黑名单:否则修好又改回来的问题会被静默吞掉。
      // 「恢复保留 + 本轮仍存在」必须一次写清:拆成 setTriage + touchFindingSeen 会留缝 ——
      // 后者按轮次单向推进,同轮静默跳过,于是库里同时留着 fixed 结论与保留态,两套 UI 判据打架。
      this.store.setFindingResolution(dup.id, round, 'still_present', null);
    } else if (dup.triage === 'dismiss') {
      this.store.bumpSuppressed(this.reviewId, round);
      return true;
    } else {
      this.store.touchFindingSeen(dup.id, round);
    }
    const updated = this.store.getFinding(dup.id);
    if (updated) this.emit('finding', updated);
    return true;
  }

  /**
   * 把追问拼上锚点/finding 上下文,让 agent 知道在聊哪一处。
   * 讨论历史一并重述:每轮复审都换新会话,且 agent 会 auto-compact ——
   * 都不能指望会话自身还记得这条线程之前说过什么。
   *
   * finding 的**当前**字段也一并给出:它可能已被 reviewer 就地编辑、被剔除、或被上一条提案改过,
   * agent 记着的还是自己首次上报的那份 —— 不重述就会拿过时的正文当依据继续讨论。
   */
  private buildFollowupPrompt(discussion: Discussion, text: string, history: Message[]): string {
    const loc = discussion.file
      ? `${discussion.file}:${discussion.line ?? ''}${discussion.lineEnd ? `-${discussion.lineEnd}` : ''}`
      : '';
    const prior = recap(history);
    if (discussion.kind === 'finding') {
      const finding = this.store.getFindingByDiscussion(discussion.id);
      if (finding) {
        return (
          `关于 finding「${finding.title}」(${finding.file}:${finding.line}):\n` +
          `${findingStateBlock(finding)}\n\n` +
          prior +
          `${text}\n\n` +
          FOLLOWUP_WRITEBACK_RULE(finding.id, finding.triage === 'dismiss')
        );
      }
    }
    // 无锚点 = reviewer 在问整体(架构 / 取舍 / 某个跨文件的疑问),得说清范围是本次改动全体,
    // 否则 agent 容易拿上一条讨论的锚点当上下文接着答。
    const head = loc ? `关于 ${loc} 处的代码:\n` : '关于本次改动整体(未锚定到具体代码位置):\n';
    const tail =
      discussion.file && discussion.line != null
        ? `\n\n如果讨论下来这确实是一个该记录的问题,调用 report_finding 提议记一条(锚点用 ${discussion.file}:${discussion.line});` +
          `它同样只生成待我确认的卡片,不会直接落库。`
        : '';
    return `${head}${prior}${text}${tail}`;
  }

  /**
   * 建/续会话的外层:失败时把 {@link conversationReady} 一并兑现。
   * 已经建起来之后才失败(turn 挂了)的,闸门早已放行,这里是空操作。
   */
  private gated<T>(run: () => Promise<T>): Promise<T> {
    return run().catch((e: unknown) => {
      this.failConversation(e);
      throw e;
    });
  }

  /** 在途期间计入 {@link isBusy};建会话与跑 turn 共用,可嵌套(start 内部还会再跑 turn)。 */
  private async track<T>(run: () => Promise<T>): Promise<T> {
    this.inFlight += 1;
    try {
      return await run();
    } finally {
      this.inFlight -= 1;
    }
  }

  /**
   * 跑一轮 turn(串行入队):累积 message-delta 作为 agent 回复文本,resolve 于 turn 结束。
   * 前一轮失败不阻断后续轮(链上 catch)。
   */
  private runTurn(
    kind: TurnKind,
    text: string,
    propose?: ProposeContext,
    stream?: ReplyStream,
  ): Promise<TurnOutcome> {
    const run = async (): Promise<TurnOutcome> => {
      // 排在队里的那些:轮到自己时会话可能已经拆了,别再发一轮出去等终局
      if (this.disposed) throw new SessionDisposedError();
      const conversationId = this.conversationId!;
      // 提案模式必须开在**队列之内**:开在外面的话,排队期间跑着的扫描 turn 会把它的
      // report_finding 记成这条讨论的提案,而扫描收尾时的复位又会让排在后面的这一问
      // 退回直接落库 —— 一次绕过 reviewer 确认的静默改动。
      this.enterTurnMode(kind, propose);
      // 归属窗口与 turn 的执行窗口必须严丝合缝:晚报一步,这一步里的工具事件就没人认领
      stream?.started();
      try {
        // 订阅要先于发起:极快的 turn(乃至 stub)会在 turn/start 应答之前就把 delta 与终局发出来
        const waiter = this.awaitTurnEnd(kind, propose?.discussionId, stream);
        try {
          waiter.identify(await this.agent.sendMessage(conversationId, text));
        } catch (e) {
          waiter.cancel(); // turn 根本没起来,别把订阅留在那儿等一个不会来的终局
          throw e;
        }
        const outcome = await waiter.end;
        if (outcome.kind === 'disposed') throw new SessionDisposedError();
        if (outcome.kind === 'stopped') return { kind: 'stopped' };
        if (outcome.kind === 'turn-failed')
          return { kind: 'failed', error: outcome.error, errorKind: outcome.errorKind };
        return { kind: 'ok', reply: waiter.reply() };
      } finally {
        this.exitTurnMode();
      }
    };
    // 排队期间也算忙:队里还压着一轮的会话被拆掉,和跑到一半被拆没有区别。
    this.inFlight += 1;
    const result = this.turnChain.then(run, run).finally(() => {
      this.inFlight -= 1;
    });
    this.turnChain = result.catch(() => undefined);
    return result;
  }

  /** 进入本 turn:写语义、闸门与取证记账都由 kind 决定(见 DuetlensMcpServer.setTurn)。 */
  private enterTurnMode(kind: TurnKind, propose?: ProposeContext): void {
    this.proposeCtx = propose ?? null;
    this.turnKind = kind;
    this.mcp?.setTurn(kind);
  }

  private exitTurnMode(): void {
    this.proposeCtx = null;
    this.turnKind = 'scan';
    this.mcp?.setTurn('scan');
  }

  private setStatus(status: 'scanning' | 'reviewing' | 'completed' | 'failed'): void {
    this.store.setReviewStatus(this.reviewId, status);
    this.emit('status', status);
  }

  /**
   * 等下一个 turn 收尾(完成、失败,或被 {@link stopScan} 叫停),并只收集属于它的回复文本。
   *
   * **一切以 turnId 为准**:被叫停的那轮之后往往还会补终局与残余 delta,谁来都收的话,
   * 那条迟到的终局会被下一次追问当成自己的(追问提前返回空回复),残余文本还会混进追问的答案。
   * turnId 要到 turn/start 应答才知道,故认领之前先扣住,认领后再逐条比对。
   */
  private awaitTurnEnd(kind: TurnKind, discussionId?: string, stream?: ReplyStream): TurnWaiter {
    type TerminalEvent = Extract<AgentEvent, { kind: 'turn-completed' | 'turn-failed' }>;
    const cleanup: (() => void)[] = [];
    let settle!: (end: TurnEnd) => void;
    const end = new Promise<TurnEnd>((resolve) => {
      settle = resolve;
    });

    let settled = false;
    const finish = (e: TurnEnd) => {
      if (settled) return; // 定性要等叫停闸门,期间可能被 stop() 抢先兑现
      settled = true;
      for (const c of cleanup) c();
      settle(e);
    };

    // 本次等待认领的 turn(identify 时填);叫停要拿它点名打断,故声明在 target 之前
    let mine: string | undefined;
    let identified = false;
    // 叫停波及本次等待时由 stopScan 填入;没被波及就一直是空 —— 后起的 turn 照自己的终局收尾
    let gate: Promise<void> | null = null;
    let stoppedMe = false;
    const classify = async (e: TurnEnd) => {
      if (gate) await gate; // 打断在途:由它的成败定性,别把打断引发的失败当成 turn 自己挂了
      finish(stoppedMe ? { kind: 'stopped' } : e);
    };
    const target: StopTarget = {
      kind,
      discussionId,
      turnId: () => (identified ? (mine ?? '') : undefined),
      begin: (g) => {
        gate = g;
      },
      stop: () => {
        stoppedMe = true;
        finish({ kind: 'stopped' });
      },
    };
    this.stopTargets.add(target);
    cleanup.push(() => this.stopTargets.delete(target));

    // 会话被释放时由 dispose 兑现:此后 agent 不会再发终局,干等就是一条永远「回复中」的线程
    const abort = () => finish({ kind: 'disposed' });
    this.liveWaiters.add(abort);
    cleanup.push(() => this.liveWaiters.delete(abort));

    /** 认领前无从判断归属的事件,先按 turnId 分组扣住(无 id 的归到 undefined 这组) */
    const heldEnds: TerminalEvent[] = [];
    const heldDeltas = new Map<string | undefined, string>();
    let reply = '';

    /**
     * 归属判定:**两边都拿得出 id** 才谈得上排除 —— 有一边不知道就只能认下,
     * 退回加此过滤之前的行为。turnId 是 agent 可选给的,一律按「不是我的」丢掉的话,
     * 遇上不带 id 的 agent 就等于每条回复都被吞光。
     */
    const isMine = (turnId: string | undefined): boolean => !turnId || !mine || turnId === mine;
    const takeEnd = (e: TerminalEvent) => {
      if (!identified) {
        heldEnds.push(e);
        return;
      }
      if (isMine(e.turnId)) void classify(e);
    };

    cleanup.push(
      this.agent.streamEvents((e) => {
        // 以下两条哨兵只由 codex 链路触发(approval 与 undelivered 是它独有的事件面)。
        // 注入的 approvalPolicy 把审批闸门全关了,codex 本不该来问这类审批;问了就说明只读策略没生效。
        // 与握手时的读回校验同一个判据,这里是它的兜底。
        if (e.kind === 'approval' && !e.expected && e.gate === 'policy') {
          finish({
            kind: 'turn-failed',
            turnId: mine ?? '',
            error: `${SANDBOX_NOT_APPLIED_CODE} codex 在只读会话里请求了 ${e.method} 审批,已拒绝并中止本轮。`,
            errorKind: 'sandbox-not-applied',
          });
          // 定性只结束**我们这边**的等待,codex 的 turn 还在跑 —— 而这条分支的前提正是
          // 「不知道它在什么策略下跑」。拆掉会话让它真的停手:打断需要对方配合,
          // 这里已经不能假定对方守规矩;何况会话留着,下一条追问又会喂进同一个坏策略里。
          // 拆的过程再出错也别变成进程级 unhandled rejection —— 判死已经落下了
          void this.dispose().catch(() => undefined);
          return;
        }
        // codex 没把对自建 MCP 的调用交给我们 —— findings 回不来了。turn 会照常跑完并
        // completed,不判死的话这一轮会以「审核完成,0 findings」收场,和「真的没问题」
        // 长得一模一样。判据只认「未送达」这一半:工具自己回的业务拒绝(schema 不合法等)
        // agent 看得到原文、改对了会重来,那是正常来回,不是故障。
        // 只认我们自己声明的工具:codex 自带的 MCP 探测工具(list_mcp_resources 等)也挂在
        // `server: 'duetlens'` 名下,它们探不到东西是常态(我们不提供 resources),
        // 拿它判死会把一轮好好的机审毙掉。
        if (
          e.kind === 'tool-call' &&
          e.server === MCP_SERVER_NAME &&
          isMcpToolName(e.tool) &&
          e.undelivered
        ) {
          finish({
            kind: 'turn-failed',
            turnId: mine ?? '',
            error: `${MCP_UNDELIVERED_CODE} codex 没把 ${e.tool} 交给 Duetlens:${e.undelivered}`,
            errorKind: 'mcp-undelivered',
          });
          // 同上:拆会话。回传链路断在 codex 那侧,留着会话只会让下一条追问也白跑。
          void this.dispose().catch(() => undefined);
          return;
        }
        if (e.kind === 'message-delta') {
          if (!identified) heldDeltas.set(e.turnId, (heldDeltas.get(e.turnId) ?? '') + e.text);
          else if (isMine(e.turnId)) {
            reply += e.text;
            stream?.delta(e.text);
          }
          return;
        }
        if (e.kind === 'turn-completed' || e.kind === 'turn-failed') takeEnd(e);
      }),
    );

    return {
      end,
      reply: () => reply,
      identify: (turnId) => {
        if (identified) return;
        identified = true;
        mine = turnId || undefined; // agent 没给 id 就退回「来什么认什么」
        // 认领要先于补发:顺序反了的话那截扣住的正文会带着空 turnId 出去
        stream?.identify(turnId);
        for (const [from, text] of heldDeltas)
          if (isMine(from)) {
            reply += text;
            stream?.delta(text);
          }
        heldDeltas.clear();
        const ends = heldEnds.splice(0);
        for (const e of ends) if (isMine(e.turnId)) void classify(e);
      },
      cancel: () => finish({ kind: 'stopped' }),
    };
  }
}
