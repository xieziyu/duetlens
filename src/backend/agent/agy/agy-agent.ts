import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentModelInfo } from '@shared/domain';
import type { AgentEvent } from '@shared/agent-events';
import { APP_VERSION } from '@shared/version';
import { resolveTool } from '../../config/tool-paths';
import { openPiBridge, type PiBridge } from '../pi/pi-bridge';
import { piErrorKind } from '../pi/pi-agent';
import type { ConversationHandle, ConversationalAgent, ResumeConversationOptions, StartConversationOptions } from '../conversational-agent';
import { AcpRpc, acpObject, type AcpObject } from './acp-rpc';

const exec = promisify(execFile);
const PROFILE = 'duetlens-acp';
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
export interface AgyAgentOptions { bridgePath: string; profileName?: string }
export function agyBridgePath(env: { packaged: boolean; resourcesPath: string; appPath: string }): string {
  return env.packaged ? path.join(env.resourcesPath, 'agy/mcp-stdio.cjs') : path.join(env.appPath, 'src/backend/agent/agy/mcp-stdio.cjs');
}

/** 源码和其他用户目录一律不可写；仅放行 agy 专用状态目录与本次运行的临时目录。 */
export function agySandboxPolicy(state: string, temporary: string): string {
  return `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath ${JSON.stringify(state)}) (subpath ${JSON.stringify(temporary)}) (literal "/dev/null"))`;
}
function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}

export function agyPermissionDecision(method: string, params: AcpObject, sessionId: string | undefined, tools: ReadonlySet<string>): unknown {
  if (method !== 'session/request_permission') throw new Error('不提供客户端文件系统或终端');
  const tool = acpObject(params.toolCall);
  const name = typeof tool.name === 'string' ? tool.name : '';
  const allowed = !!sessionId && params.sessionId === sessionId && tools.has(name) && tool.kind === 'other';
  const option = array(params.options).map(acpObject).find(option => option.kind === 'allow_once');
  return { outcome: allowed && option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
}

/** 官方 agy acp + 每会话 MCP；不载入默认自定义工具、不提供客户端终端和文件写入。 */
export class AgyAgent implements ConversationalAgent {
  private events = new EventEmitter();
  private rpc?: AcpRpc;
  private bridge?: PiBridge;
  private runtime?: string;
  private sessionId?: string;
  private disposed = false;
  private turn?: { id: string; visible: boolean; tools: boolean; done: Promise<void>; finish: () => void };
  private toolNames = new Set<string>();
  private calls = new Map<string, { name: string; args: unknown }>();
  models: AgentModelInfo[] = [];
  constructor(private options: AgyAgentOptions) {}
  streamEvents(handler: (event: AgentEvent) => void): () => void {
    this.events.on('event', handler); return () => this.events.off('event', handler);
  }
  private emit(event: AgentEvent): void { if (!this.disposed) this.events.emit('event', event); }
  startConversation(options: StartConversationOptions): Promise<ConversationHandle> { return this.launch(options); }
  resumeConversation(options: ResumeConversationOptions): Promise<ConversationHandle> { return this.launch(options, options.conversationId); }
  private async launch(options: StartConversationOptions, resume?: string): Promise<ConversationHandle> {
    if (this.disposed || this.rpc) throw new Error('agy 实例已启动或释放');
    if (process.platform !== 'darwin') throw new Error('agy 审核目前仅支持 macOS 的只读沙箱');
    if (resume && !/^[a-zA-Z0-9_-]{1,128}$/.test(resume)) throw new Error('agy 会话 ID 无效');
    const profileName = this.options.profileName ?? PROFILE;
    if (!/^duetlens-[a-zA-Z0-9_-]+$/.test(profileName)) throw new Error('agy 专用配置名称无效');
    const cwd = await realpath(options.cwd);
    const state = path.join(os.homedir(), '.gemini', profileName);
    await mkdir(state, { recursive: true, mode: 0o700 });
    const stateRoot = await realpath(state);
    if (overlaps(cwd, stateRoot)) throw new Error('被审仓库与 agy 状态目录重叠，无法保证只读');
    this.runtime = await mkdtemp(path.join(os.tmpdir(), 'duetlens-agy-'));
    const root = await realpath(this.runtime);
    const temporary = path.join(root, 'tmp'); await mkdir(temporary, { mode: 0o700 });
    if (overlaps(cwd, temporary)) throw new Error('被审仓库与 agy 临时目录重叠，无法保证只读');
    const policy = agySandboxPolicy(stateRoot, temporary);
    try {
      // 先在我们自己的空目录验证内核写入拒绝，再允许 agy 读取用户代码。
      const marker = path.join(root, 'must-not-write');
      let denied = false;
      try { await exec('/usr/bin/sandbox-exec', ['-p', policy, '/usr/bin/touch', marker]); } catch { denied = true; }
      if (!denied || existsSync(marker)) throw new Error('agy 只读沙箱校验失败');
      await writeFile(path.join(stateRoot, 'settings.json'), JSON.stringify({ agentMode: '', toolPermission: 'strict', permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)'] } }), { mode: 0o600 });
      this.bridge = await openPiBridge(options.mcpUrl, options.mcpToken);
      this.toolNames = new Set(this.bridge.toolNames.map(name => `mcp_duetlens_${name}`));
      this.rpc = new AcpRpc('/usr/bin/sandbox-exec', ['-p', policy, resolveTool('agy'), 'acp', '--app-data-dir', profileName, '--include-default-customizations=false'], cwd, { ...process.env, TMPDIR: temporary }, (method, params) => this.permission(method, params));
      this.rpc.on('notification', (method: string, params: AcpObject) => this.notification(method, params));
      this.rpc.on('failure', (error: Error) => this.finish(error));
      const init = await this.rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'duetlens', version: APP_VERSION } });
      if (init.protocolVersion !== 1 || acpObject(init.agentInfo).name !== 'Antigravity ACP Server') throw new Error('agy ACP 协议不兼容');
      const capabilities = acpObject(init.agentCapabilities);
      if (resume && capabilities.loadSession !== true) throw new Error('此 agy 版本不支持续接会话');
      const systemPrompt = acpObject(acpObject(acpObject(capabilities._meta).antigravity).systemPrompt);
      if (options.baseInstructions && systemPrompt.append !== true) throw new Error('此 agy 版本无法注入审核指令');
      const session = await this.rpc.request(resume ? 'session/load' : 'session/new', {
        cwd, ...(resume ? { sessionId: resume } : {}),
        mcpServers: [{ name: 'duetlens', command: resolveTool('node'), args: [this.options.bridgePath], env: [{ name: 'DUETLENS_PI_ENDPOINT', value: this.bridge.url }, { name: 'DUETLENS_PI_TOKEN', value: this.bridge.token }, { name: 'DUETLENS_APP_VERSION', value: APP_VERSION }] }],
        ...(options.baseInstructions ? { _meta: { antigravity: { systemPrompt: { append: options.baseInstructions } } } } : {}),
      });
      const id = resume ?? session.sessionId;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('agy 没有返回有效会话 ID');
      this.sessionId = id;
      const modes = acpObject(session.modes);
      if (!array(modes.availableModes).some(mode => acpObject(mode).id === 'default')) throw new Error('agy 缺少受控执行模式');
      await this.rpc.request('session/set_mode', { sessionId: id, modeId: 'default' });
      let model = String(acpObject(session.models).currentModelId ?? '');
      // 官方对第三方模型的 ACP 客户端有额外限制；这里先只开放普通 Gemini 模型。
      this.models = array(acpObject(session.models).availableModels).map(acpObject).filter(entry => typeof entry.modelId === 'string' && entry.modelId.startsWith('gemini-') && !entry.modelId.includes('orchestrator')).map(entry => ({ id: String(entry.modelId), model: String(entry.modelId), displayName: String(entry.name ?? entry.modelId), description: 'agy 官方 ACP 模型', isDefault: entry.modelId === model }));
      if (!options.model && !this.models.some(entry => entry.model === model)) throw new Error('请为 agy 选择受支持的 Gemini 模型');
      if (options.model) {
        if (!this.models.some(entry => entry.model === options.model)) throw new Error('指定的 agy Gemini 模型不可用');
        await this.rpc.request('session/set_model', { sessionId: id, modelId: options.model }); model = options.model;
      }
      if (options.reasoningEffort) {
        const config = array(session.configOptions).map(acpObject).find(option => option.id === 'thought_level');
        if (config && array(config.options).some(option => acpObject(option).value === options.reasoningEffort)) {
          await this.rpc.request('session/set_config_option', { sessionId: id, configId: 'thought_level', value: options.reasoningEffort });
          const effective = model.replace(/-(?:low|medium|high|xhigh)$/, '') + '-' + options.reasoningEffort;
          if (this.models.some(entry => entry.model === effective)) model = effective;
        }
      }
      // 确认是本会话的 helper 已取到实际工具清单，避免「连接成功但工具没装上」。
      if (this.bridge.toolNames.length) {
        let timeout: NodeJS.Timeout | undefined;
        try {
          const handshake = await Promise.race([this.bridge.handshake, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('agy 审核工具握手超时')), 15000); })]);
          if (handshake.activeTools.length !== this.bridge.toolNames.length || handshake.activeTools.some(name => !this.bridge!.toolNames.includes(name))) throw new Error('agy 审核工具清单不匹配');
        }
        finally { clearTimeout(timeout); }
      }
      return { conversationId: id, model: model || undefined };
    } catch (error) { this.dispose(); throw error; }
  }
  private permission(method: string, params: AcpObject): unknown {
    return agyPermissionDecision(method, params, this.sessionId, this.toolNames);
  }
  private notification(method: string, params: AcpObject): void {
    if (method !== 'session/update' || params.sessionId !== this.sessionId || !this.turn) return;
    const update = acpObject(params.update);
    if (update.sessionUpdate === 'agent_message_chunk') {
      const content = acpObject(update.content);
      if (content.type === 'text' && typeof content.text === 'string') { this.turn.visible = true; this.emit({ kind: 'message-delta', text: content.text, turnId: this.turn.id }); }
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const id = String(update.toolCallId ?? '');
      const initialName = String(update.name ?? '').replace(/^mcp_duetlens_/, '');
      if (id && this.toolNames.has(`mcp_duetlens_${initialName}`)) this.calls.set(id, { name: initialName, args: update.rawInput });
      const call = this.calls.get(id);
      if (call && typeof update.status === 'string') {
        this.turn.tools = true;
        this.emit({ kind: 'tool-call', server: 'duetlens', tool: call.name, status: ['pending', 'in_progress'].includes(update.status) ? 'in_progress' : update.status, args: update.rawInput ?? call.args });
      }
    }
  }
  async sendMessage(conversationId: string, text: string): Promise<string> {
    if (this.disposed || !this.rpc || conversationId !== this.sessionId) throw new Error('agy 会话不可用');
    if (this.turn) throw new Error('agy 正在处理上一轮');
    if (!text.trim()) throw new Error('消息不能为空');
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    this.calls.clear();
    const turn = this.turn = { id: randomUUID(), visible: false, tools: false, done, finish };
    this.emit({ kind: 'turn-started', turnId: turn.id });
    void this.rpc.request('session/prompt', { sessionId: conversationId, prompt: [{ type: 'text', text }] }, 0).then(result => {
      if (this.turn !== turn) return;
      if (!['end_turn', 'cancelled'].includes(String(result.stopReason))) this.finish(new Error(`agy 本轮未完成：${result.stopReason}`));
      else if (result.stopReason !== 'cancelled' && !turn.visible && !turn.tools) this.finish(new Error('agy 本轮没有产出回复或审核工具调用'));
      else this.finish();
    }, error => { if (this.turn === turn) this.finish(error); });
    return turn.id;
  }
  private finish(error?: Error): void {
    const turn = this.turn; if (!turn) return;
    this.turn = undefined; turn.finish();
    this.calls.clear();
    this.emit(error ? { kind: 'turn-failed', turnId: turn.id, error: error.message, errorKind: piErrorKind(error.message) } : { kind: 'turn-completed', turnId: turn.id });
  }
  async interrupt(conversationId: string, turnId: string): Promise<void> {
    const turn = this.turn;
    if (!turn || turn.id !== turnId || conversationId !== this.sessionId || !this.rpc) return;
    this.rpc.notify('session/cancel', { sessionId: conversationId });
    let timer: NodeJS.Timeout | undefined;
    try { await Promise.race([turn.done, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('agy 取消超时')), 10000); })]); }
    catch (error) { this.finish(error as Error); this.dispose(); throw error; }
    finally { clearTimeout(timer); }
  }
  dispose(): void {
    if (this.disposed) return;
    this.finish(new Error('agy 会话已释放')); this.disposed = true;
    this.rpc?.stop(); void this.bridge?.close().catch(() => undefined);
    const runtime = this.runtime;
    if (runtime) setTimeout(() => { void rm(runtime, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined); }, 1500).unref();
    this.events.removeAllListeners();
  }
}

/** 零模型调用，仅创建空 ACP 会话读取官方返回的可用模型；不发 prompt。 */
export async function probeAgy(options: AgyAgentOptions): Promise<AgentModelInfo[]> {
  const agent = new AgyAgent(options);
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'duetlens-agy-models-'));
  try {
    await agent.startConversation({ cwd });
    return agent.models;
  } finally { agent.dispose(); await rm(cwd, { recursive: true, force: true }); }
}
