import { EventEmitter } from 'node:events';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export type AcpObject = Record<string, unknown>;
export const acpObject = (value: unknown): AcpObject => value && typeof value === 'object' && !Array.isArray(value) ? value as AcpObject : {};

/** ACP v1 的 JSONL 通道；反向请求默认拒绝，不接管客户端文件系统或终端。 */
export class AcpRpc extends EventEmitter {
  private child: ChildProcessWithoutNullStreams;
  private next = 0;
  private buffer = '';
  private ended = false;
  private pending = new Map<number, { resolve: (value: AcpObject) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }>();
  constructor(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
    private reverse: (method: string, params: AcpObject) => unknown) {
    super();
    this.child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (data: string) => this.consume(data));
    // stderr 可能包含模型请求或授权信息，不透传到 UI 或日志。
    this.child.stderr.on('data', () => {});
    this.child.stdin.on('error', () => this.fail(new Error('agy 输入通道已关闭')));
    this.child.on('error', (error) => this.fail(new Error(`无法启动 agy：${error.message}`)));
    this.child.on('exit', (code) => this.fail(new Error(`agy 执行进程已退出 (${code ?? 'signal'})`)));
  }
  private consume(data: string): void {
    if (this.ended) return;
    this.buffer += data;
    if (Buffer.byteLength(this.buffer) > 16 * 1024 * 1024) { this.fail(new Error('agy ACP 消息超过上限')); this.stop(); return; }
    let index: number;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index); this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message: AcpObject;
      try { message = acpObject(JSON.parse(line)); } catch { this.fail(new Error('agy ACP 返回了无效 JSON')); this.stop(); return; }
      if (typeof message.method === 'string') {
        if (message.id !== undefined) {
          try { this.write({ id: message.id, result: this.reverse(message.method, acpObject(message.params)) }); }
          catch { this.write({ id: message.id, error: { code: -32601, message: 'Client operation denied' } }); }
        } else this.emit('notification', message.method, acpObject(message.params));
      } else if (typeof message.id === 'number') {
        const request = this.pending.get(message.id);
        if (!request) continue;
        this.pending.delete(message.id); clearTimeout(request.timer);
        const error = acpObject(message.error);
        if (message.error) request.reject(new Error(`agy ACP ${error.code}: ${String(error.message ?? '请求失败')}`));
        else request.resolve(acpObject(message.result));
      }
    }
  }
  private write(message: AcpObject): void {
    if (this.ended) throw new Error('agy ACP 已关闭');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
  request(method: string, params: AcpObject, timeout = 30000): Promise<AcpObject> {
    if (this.ended) return Promise.reject(new Error('agy ACP 已关闭'));
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = timeout > 0 ? setTimeout(() => {
        this.pending.delete(id); reject(new Error(`agy ${method} 超时`));
      }, timeout) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  notify(method: string, params: AcpObject): void { this.write({ method, params }); }
  private fail(error: Error): void {
    if (this.ended) return;
    this.ended = true;
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(error); }
    this.pending.clear(); this.emit('failure', error);
  }
  stop(): void {
    this.fail(new Error('agy 会话已释放'));
    // worker 和 MCP 子进程必须一起释放，避免主进程退出后后台仍在执行。
    const pid = this.child.pid;
    if (pid) {
      try { process.kill(-pid, 'SIGTERM'); } catch { /* 已退出 */ }
      setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* 已退出 */ } }, 1000).unref();
    }
  }
}
