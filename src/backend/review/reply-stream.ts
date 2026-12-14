/**
 * delta 的合流窗口。逐 token 外发是几百条 IPC 换同一屏文字,而 50ms 的滞后在屏上看不出来;
 * 合流只作用于外发,TurnWaiter.reply 仍逐条累加。
 */
const STREAM_FLUSH_MS = 50;

export interface ReplyStreamEmitter {
  started: (discussionId: string) => void;
  delta: (discussionId: string, turnId: string, text: string) => void;
  ended: (discussionId: string, turnId: string, outcome: 'ok' | 'failed' | 'stopped') => void;
}

/**
 * 一条追问的流式回执。生命周期与那一问的 turn 同宽:起跑、逐段出字、收尾各发一次事件。
 * 收尾必须先把残余 delta 吐净,避免滞后的半句排在落库消息之后到达。
 */
export class ReplyStream {
  private pending = '';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private turnId = '';
  private ended = false;

  constructor(
    private readonly discussionId: string,
    private readonly emitter: ReplyStreamEmitter,
  ) {}

  started(): void {
    if (this.ended) return;
    this.emitter.started(this.discussionId);
  }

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
    this.emitter.delta(this.discussionId, this.turnId, text);
  }

  end(outcome: 'ok' | 'failed' | 'stopped'): void {
    if (this.ended) return;
    this.flush();
    this.ended = true;
    this.emitter.ended(this.discussionId, this.turnId, outcome);
  }
}
