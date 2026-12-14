import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  isInitializeRequest,
} from '@modelcontextprotocol/sdk/types.js';
import type { ProposalKind, ProposalPatch, TurnKind } from '@shared/domain';
import {
  dismissFindingSchema,
  judgeFindingSchema,
  reportFindingSchema,
  resolveFindingSchema,
  restoreFindingSchema,
  updateFindingSchema,
  writeSummarySchema,
} from '@shared/domain-schemas';
import type { CodeSearchInput, CodeSearchResult } from '../source/source';
import { APP_VERSION } from '@shared/version';
import { MCP_ARG, MCP_SERVER_NAME, MCP_TOOL } from '@shared/mcp-contract';
import {
  dropUndefined,
  evidenceKey,
  formatSearchResult,
  PROPOSED,
  reject,
  sliceLines,
  toolsFor,
  WRITE_MODE,
  type McpWriteMode,
} from './mcp-tools';

export type { McpWriteMode };

/** report_finding 上报的一条 finding(对齐 docs/design/data-model.md 可编辑字段)。 */
export interface ReportedFinding {
  /** MCP server 生成并回传给 agent,后续 update_finding 用它定位 */
  id: string;
  severity: 'high' | 'medium' | 'low';
  category?: string;
  title: string;
  body: string;
  file: string;
  line: number;
  suggestion?: string;
}

/** update_finding 的部分更新(对话打磨后回写)。 */
export interface ReportedFindingUpdate {
  findingId: string;
  severity?: 'high' | 'medium' | 'low';
  /** null = 清空分类(缺省才是「不改」) */
  category?: string | null;
  title?: string;
  body?: string;
  suggestion?: string | null;
}

/** resolve_finding 的表态(复审轮次里对上一轮 finding 的判定)。 */
export interface ReportedFindingResolution {
  findingId: string;
  status: 'fixed' | 'still_present' | 'wont_fix';
  note?: string;
}

/** dismiss_finding / restore_finding 的裁决意见(理由必填,会成为剔除理由 / 恢复依据)。 */
export interface ReportedFindingTriage {
  findingId: string;
  reason: string;
}

/** propose 模式下一次写 finding 的意图;由 ReviewSession 落成 finding_proposals 的一行。 */
export interface ProposedFindingChange {
  kind: ProposalKind;
  /** kind='create' 时为 null(finding 尚不存在) */
  findingId: string | null;
  patch: ProposalPatch;
}

/**
 * 提案的受理结果。EventEmitter 没有返回值,故由发起方传一个可写对象、接收方就地填 ——
 * emit 是同步的,回来即已定。
 */
export interface ProposalOutcome {
  accepted: boolean;
  /** 未受理的原因,原样回给 agent */
  reason: string;
}

/** 供 agent 读取源码/diff 的回调;由 review 会话注入真实数据。 */
export interface McpContentProviders {
  getDiff: () => string | Promise<string>;
  getFile: (path: string) => string | Promise<string>;
  /** 缺省表示本 source 搜不了(如 github-pr 无本地代码树),此时 search_code 不会被声明。 */
  searchCode?: (input: CodeSearchInput) => Promise<CodeSearchResult>;
  /** 按 id 取该 finding 锚定的文件路径,供 judge_finding 的取证闸判断「本轮读过它没有」。 */
  findingFile?: (findingId: string) => string | null;
}

/**
 * Duetlens 对 codex 暴露的 in-process HTTP MCP server(StreamableHTTP)。
 * findings 经 report_finding 实时回传落进 app 状态,取代 1.0 watch 文件。
 *
 * 写 finding 的四个工具(report / update / dismiss / restore)在 `propose` 模式下不落库,
 * 改发 'finding-proposal';语义与模式切换见 {@link McpWriteMode}。
 *
 * 事件:'finding' (ReportedFinding) · 'finding-update' (ReportedFindingUpdate)
 * · 'finding-resolution' (ReportedFindingResolution) · 'finding-proposal' (ProposedFindingChange)
 * · 'finding-verdict' (JudgeFindingInput) · 'summary' (WriteSummaryInput) · 'tool-call' (name, args)。
 */
export class DuetlensMcpServer extends EventEmitter {
  private httpServer?: http.Server;
  private readonly transports = new Map<string, StreamableHTTPServerTransport>();
  /** 本 server 的 bearer 令牌;agent 经环境变量携带,隔离本地其他进程。 */
  readonly token: string;
  private turn: TurnKind = 'scan';
  /**
   * 本 turn 内已实际取证过的文件。**由工具调用记账,不听 agent 自述** ——
   * 模型可以在散文里伪造一段引用,但伪造不了一次被后端记下的工具调用。
   * verdict 的硬闸就建在这上面(见 update_finding 的 verdict 分支)。
   */
  private readonly evidence = new Set<string>();
  /** 单 turn 内按路径缓存 get_file 原文,避免同一文件多次分段读取重复 spawn git / 调 GitHub API。 */
  private readonly fileCache = new Map<string, string>();
  private fileCacheBytes = 0;

  private get writeMode(): McpWriteMode {
    return WRITE_MODE[this.turn];
  }

  constructor(private readonly providers: McpContentProviders, token: string = randomUUID()) {
    super();
    this.token = token;
  }

  /**
   * 切到某一类 turn(写语义、闸门与取证记账都随它)。由 ReviewSession 在每个 turn 前后设置;
   * turn 是串行的(见 ReviewSession.turnChain),故单个字段够用,不会有两个 turn 互相看到对方的语义。
   */
  setTurn(kind: TurnKind): void {
    this.turn = kind;
    // 取证记账按 turn 重置:自检轮要的是「**本轮**重新读过原文」,
    // 沿用上一轮的记录等于默许凭记忆写引用,硬闸就白设了。
    this.evidence.clear();
    this.fileCache.clear();
    this.fileCacheBytes = 0;
  }

  /**
   * 发一条提案并按**受理结果**作答。接收方会因 finding 不存在 / 不属于本 review 而丢弃它,
   * 那时必须以 isError 告诉 agent 重来 —— 否则它拿着一句「卡片已呈现」去向 reviewer 复述,
   * 而界面上根本没有那张卡。
   */
  private propose(change: ProposedFindingChange, what: string) {
    const outcome: ProposalOutcome = { accepted: false, reason: '没有可呈现提案的讨论上下文' };
    this.emit('finding-proposal', change, outcome);
    if (!outcome.accepted) {
      return {
        content: [{ type: 'text' as const, text: `提案未记录:${outcome.reason}。请核对后重新调用。` }],
        isError: true,
      };
    }
    return { content: [{ type: 'text' as const, text: PROPOSED(what) }] };
  }

  /** 监听在 127.0.0.1 上;端口 0 = 系统分配,返回 codex 用的 url。 */
  async listen(port = 0): Promise<string> {
    this.httpServer = http.createServer((req, res) => this.onRequest(req, res));
    await new Promise<void>((resolve) => this.httpServer!.listen(port, '127.0.0.1', resolve));
    const { port: actual } = this.httpServer!.address() as AddressInfo;
    return `http://127.0.0.1:${actual}/mcp`;
  }

  async close(): Promise<void> {
    for (const t of this.transports.values()) await t.close();
    this.transports.clear();
    this.fileCache.clear();
    this.fileCacheBytes = 0;
    const server = this.httpServer;
    this.httpServer = undefined;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private onRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${this.token}`) {
      res.writeHead(401).end('未授权');
      return;
    }
    if (req.method === 'POST') {
      this.readBody(req)
        .then((body) => this.handlePost(req, res, body))
        .catch((e) => {
          res.writeHead(400).end(String(e));
        });
      return;
    }
    // GET(SSE 流)/ DELETE(结束会话)按 session 路由
    const sid = req.headers['mcp-session-id'] as string | undefined;
    const transport = sid ? this.transports.get(sid) : undefined;
    if (!transport) {
      res.writeHead(400).end('未知会话');
      return;
    }
    transport.handleRequest(req, res);
  }

  private async handlePost(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: unknown,
  ): Promise<void> {
    const sid = req.headers['mcp-session-id'] as string | undefined;
    let transport = sid ? this.transports.get(sid) : undefined;

    if (!transport && isInitializeRequest(body)) {
      // 每个会话独立 Server + transport,tool 处理器闭包共享本实例状态,
      // 规避 codex 多次 initialize 时单 Server 连多 transport 的冲突。
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          this.transports.set(id, transport!);
        },
      });
      transport.onclose = () => {
        if (transport!.sessionId) this.transports.delete(transport!.sessionId);
      };
      await this.buildMcpServer().connect(transport);
    }

    if (!transport) {
      res.writeHead(400).end('缺少会话或非 initialize 请求');
      return;
    }
    await transport.handleRequest(req, res, body);
  }

  private buildMcpServer(): Server {
    const server = new Server(
      { name: MCP_SERVER_NAME, version: APP_VERSION },
      { capabilities: { tools: {}, resources: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: toolsFor(!!this.providers.searchCode),
    }));

    // 我们不发布 resources —— 改动面与源码都从工具走。但 codex 会主动探(它自带
    // list_mcp_resources,提示词还鼓励「优先用 resources」),不应答就是一次 -32601 报错,
    // 在界面上长成一条失败的工具调用。空列表是这里的诚实答案。
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));
    server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [] }));

    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const { name, arguments: args = {} } = req.params;
      this.emit('tool-call', name, args);

      if (name === MCP_TOOL.reportFinding) {
        const input = args as Omit<ReportedFinding, 'id'>;
        if (this.writeMode === 'propose') {
          // 提案同样要过 ingress 校验:直接落库那条路由 ReviewSession 兜着,提案这条没有 ——
          // 不校验的话非法 severity / 缺字段会一路存进 finding_proposals,采纳时才炸。
          const parsed = reportFindingSchema.safeParse(input);
          if (!parsed.success) return reject(MCP_TOOL.reportFinding, parsed.error);
          return this.propose(
            { kind: 'create', findingId: null, patch: parsed.data },
            '把它记为一条新 finding',
          );
        }
        const f: ReportedFinding = { id: randomUUID(), ...input };
        this.emit('finding', f);
        // 回传 id,供后续 update_finding 定位
        return { content: [{ type: 'text', text: `finding recorded, id=${f.id}` }] };
      }
      if (name === MCP_TOOL.updateFinding) {
        // 自检轮不得改动 finding 本体。取证硬闸设在 judge_finding 上,而这条路能改 severity /
        // 正文 / suggestion —— 不拦的话,「降个级」「在 body 里补一句存疑」就是一道绕开取证的侧门,
        // 而且直接改变了 reviewer 待处置与待提交的内容。那正是「裁决是标注不是动作」要护住的东西。
        //
        // resolve_finding 有意不在此列:它写的是本轮表态,是复审 turn 的正常产物,
        // 自检轮补一条漏掉的表态是合理的(note 必填且要求自足),它不碰 finding 本体。
        if (this.turn === 'selfcheck') {
          return {
            content: [
              {
                type: 'text',
                text: `自检轮不改动 finding 本体。判它不成立请用 ${MCP_TOOL.judgeFinding}(判据会挂在它旁边给 reviewer 看);发现的是**新**问题就用 ${MCP_TOOL.reportFinding} 另报一条。`,
              },
            ],
            isError: true,
          };
        }
        const a = args as Record<string, unknown>;
        const update: ReportedFindingUpdate = {
          findingId: String(a[MCP_ARG.findingId] ?? ''),
          severity: a.severity as ReportedFindingUpdate['severity'],
          category: a.category as string | null | undefined,
          title: a.title as string | undefined,
          body: a.body as string | undefined,
          suggestion: a.suggestion as string | undefined,
        };
        if (this.writeMode === 'propose') {
          // 落库前先把没给的字段摘掉:zod 的 optional 会把显式 undefined 原样带过,
          // 留着既数不清「到底改了几个字段」,也会在 patch JSON 里存下一串空键。
          const parsed = updateFindingSchema.safeParse(dropUndefined(update));
          if (!parsed.success) return reject(MCP_TOOL.updateFinding, parsed.error);
          const { findingId, ...patch } = parsed.data;
          // 一个字段都没给 = 什么也没提;放行只会在对话里留一张「未改动任何字段」的空卡片
          if (Object.keys(patch).length === 0) {
            return {
              content: [
                {
                  type: 'text',
                  text: 'update_finding 至少要给一个待改字段(severity / category / title / body / suggestion),未记录。',
                },
              ],
              isError: true,
            };
          }
          return this.propose({ kind: 'update', findingId, patch }, '更正这条 finding');
        }
        this.emit('finding-update', update);
        return { content: [{ type: 'text', text: `finding updated, id=${update.findingId}` }] };
      }
      if (name === MCP_TOOL.dismissFinding || name === MCP_TOOL.restoreFinding) {
        const a = args as Record<string, unknown>;
        const kind = name === MCP_TOOL.dismissFinding ? 'dismiss' : 'restore';
        // 剔除/恢复始终是 reviewer 的判断,只在他在场的讨论里作为提案提出。机审轮没有人可确认,
        // 就地放行等于让 agent 自己关掉自己报的问题(rerun.md:连 wont_fix 都不自动剔除)。
        if (this.writeMode !== 'propose') {
          return {
            content: [
              {
                type: 'text',
                text: `${name} 只能在与 reviewer 的讨论中使用(剔除是 reviewer 的判断)。自检轮请改用 ${MCP_TOOL.judgeFinding} 判 refuted 并写清判据 —— 它会把你的结论挂在 finding 旁边给人看,而不是替人做决定。`,
              },
            ],
            isError: true,
          };
        }
        // 理由是这两个动作的**全部**内容(剔除不改正文,恢复不改任何字段),空理由等于什么也没提;
        // 且它会注入下一轮复审,静默收下只会让下一轮拿到一条没有依据的抑制项。
        const schema = kind === 'dismiss' ? dismissFindingSchema : restoreFindingSchema;
        const parsed = schema.safeParse({
          findingId: String(a[MCP_ARG.findingId] ?? ''),
          reason: String(a.reason ?? '').trim(),
        } satisfies ReportedFindingTriage);
        if (!parsed.success) return reject(name, parsed.error);
        return this.propose(
          { kind, findingId: parsed.data.findingId, patch: { reason: parsed.data.reason } },
          kind === 'dismiss' ? '剔除这条 finding' : '恢复这条 finding',
        );
      }
      if (name === MCP_TOOL.resolveFinding) {
        const a = args as Record<string, unknown>;
        const resolution: ReportedFindingResolution = {
          findingId: String(a[MCP_ARG.findingId] ?? ''),
          status: a.status as ReportedFindingResolution['status'],
          note: a.note as string | undefined,
        };
        // 唯一一处会把校验结果回给 agent 的入口:静默丢弃的话,漏了 note 的表态照样落库,
        // 而复核说明取代首轮正文的契约就此落空(下游只剩一句没有依据的结论)。
        const check = resolveFindingSchema.safeParse(resolution);
        if (!check.success) return reject('resolve_finding', check.error);
        this.emit('finding-resolution', resolution);
        return {
          content: [{ type: 'text', text: `finding resolved as ${resolution.status}, id=${resolution.findingId}` }],
        };
      }
      if (name === MCP_TOOL.writeSummary) {
        // 总结是机审那一轮的收尾结论,记着它写于第几轮;讨论轮放行会让一句追问顶掉
        // 本轮的总结,还把轮次刷成"已重写"。这一轮的看法说进回复即可。
        if (this.writeMode === 'propose') {
          return {
            content: [
              {
                type: 'text',
                text: 'write_summary 只在机审收尾时调用。讨论中请把结论写进回复,由 reviewer 决定是否改总结。',
              },
            ],
            isError: true,
          };
        }
        const parsed = writeSummarySchema.safeParse(args);
        if (!parsed.success) return reject(MCP_TOOL.writeSummary, parsed.error);
        this.emit('summary', parsed.data);
        const n = parsed.data.files.length;
        return {
          content: [{ type: 'text', text: `summary recorded${n ? `, ${n} file(s) flagged` : ''}` }],
        };
      }
      if (name === MCP_TOOL.judgeFinding) {
        // 裁决只在自检轮成立。首轮放行的话,agent 会给自己刚写的 finding 盖一个 confirmed ——
        // 自我确认的墨水会把「裁决过的条目最终被 reviewer 怎么处置」这份数据整个稀释掉。
        if (this.turn !== 'selfcheck') {
          return {
            content: [
              {
                type: 'text',
                text: `${MCP_TOOL.judgeFinding} 只在对抗自检轮可用。首轮请专心上报;讨论轮请用 dismiss_finding / update_finding。`,
              },
            ],
            isError: true,
          };
        }
        const a = args as Record<string, unknown>;
        const parsed = judgeFindingSchema.safeParse({
          findingId: String(a[MCP_ARG.findingId] ?? ''),
          verdict: a[MCP_ARG.verdict],
          note: a.note,
        });
        if (!parsed.success) return reject(MCP_TOOL.judgeFinding, parsed.error);
        // 取证硬闸。散文里的引用可以是编的,一次被记账的 get_file / search_code 不能 ——
        // 工具错误会回到模型手里,它下一步就会真的去读原文,这正是我们要的。
        // 解析限定在本 review 内(见 McpContentProviders.findingFile)。查不到就是查不到 ——
        // 从前这里把「不存在」与「无需取证」都折叠成放行,于是未知 id 既绕过取证闸、又拿到一句
        // recorded;而**别的 review** 的有效 id 更会一路写到那条 finding 上去。
        const file = this.providers.findingFile?.(parsed.data.findingId) ?? null;
        if (!file) {
          return {
            content: [
              {
                type: 'text',
                text: `裁决未记录:本次审核里没有 id=${parsed.data.findingId} 这条 finding。请从自检指令给出的清单里取 id。`,
              },
            ],
            isError: true,
          };
        }
        // 闸门只认这里记下的调用:模型手上还有 shell,完全可能 `cat` 过这个文件就来下裁决。
        // 那时它自认已读过原文,一句「还没取证」在它看来是工具坏了 —— 于是要么重试同一次调用,
        // 要么放弃裁决。故错误文案必须点破口径,并把能自救的那次调用原样写出来。
        if (!this.evidence.has(evidenceKey(file))) {
          return {
            content: [
              {
                type: 'text',
                text:
                  `裁决未记录:本轮没有经由本工具集读过 ${file}。用 shell / cat 读过、或凭上一 turn 的印象都不算 —— ` +
                  `取证只认 get_file 与 search_code 记下的调用。\n` +
                  `请先调 get_file({ path: "${file}", start, end })(取锚点附近那一段就够)` +
                  `或用 search_code 搜回该 finding 引用的原文,再重下这条裁决。`,
              },
            ],
            isError: true,
          };
        }
        this.emit('finding-verdict', parsed.data);
        return {
          content: [
            { type: 'text', text: `verdict recorded: ${parsed.data.verdict}, id=${parsed.data.findingId}` },
          ],
        };
      }
      if (name === MCP_TOOL.getDiff) {
        return { content: [{ type: 'text', text: await this.providers.getDiff() }] };
      }
      if (name === MCP_TOOL.getFile) {
        const a = args as { path?: string; start?: number; end?: number };
        const filePath = String(a.path ?? '');
        const key = evidenceKey(filePath);
        let full = this.fileCache.get(key);
        if (full === undefined) {
          try {
            full = await this.providers.getFile(filePath);
          } catch (e) {
            // 读不到就别记账也不缓存:取证闸问的是「你真读到原文了吗」,一次失败的读取回答不了这个。
            return {
              content: [{ type: 'text', text: `读取失败:${e instanceof Error ? e.message : String(e)}` }],
              isError: true,
            };
          }
          // 缓存上限 64 文件 / 4MB,避免大仓库单轮爆内存
          const byteLen = full.length * 2;
          if (byteLen <= 1024 * 1024) {
            if (this.fileCache.size >= 64 || this.fileCacheBytes + byteLen > 4 * 1024 * 1024) {
              this.fileCache.clear();
              this.fileCacheBytes = 0;
            }
            this.fileCache.set(key, full);
            this.fileCacheBytes += byteLen;
          }
        }
        this.evidence.add(key);
        return { content: [{ type: 'text', text: sliceLines(full, a.start, a.end) }] };
      }
      if (name === MCP_TOOL.searchCode) {
        const search = this.providers.searchCode;
        // 工具本就不声明(toolsFor),真调到这里说明 agent 在凭想象调用 —— 说清搜不了,
        // 别让它把这次失败读成「搜过了,没有」。
        if (!search) {
          return {
            content: [
              {
                type: 'text',
                text: '本次审核的代码来源不支持搜索(无本地代码树)。这不是「没搜到」——请改用 get_diff / get_file 取证,不要据此推断符号不存在。',
              },
            ],
            isError: true,
          };
        }
        const a = args as Record<string, unknown>;
        const query = String(a[MCP_ARG.query] ?? '').trim();
        if (!query) {
          return {
            content: [{ type: 'text', text: 'search_code 需要非空的 query。' }],
            isError: true,
          };
        }
        const prefix = typeof a.path_prefix === 'string' ? a.path_prefix : undefined;
        let result: CodeSearchResult;
        try {
          result = await search({ query, pathPrefix: prefix });
        } catch (e) {
          // 搜索**没跑成**与「搜了没有」必须分开告诉 agent,否则它会拿一次失败当作
          // 「代码里没有」的证据 —— 那正是这个工具要拦的反向幻觉。
          return {
            content: [
              {
                type: 'text',
                text: `${e instanceof Error ? e.message : String(e)}。这不是「没搜到」—— 请用 path_prefix 缩小范围或换更具体的字面量重试,不要据此推断符号不存在。`,
              },
            ],
            isError: true,
          };
        }
        // 命中的文件计入取证:闸门问的是「本轮是否真去查过原文」,不是「读没读全」。
        // 覆盖面计量是另一回事,在 renderer 的 ActivityLog.paths,那边只认 get_file。
        for (const f of result.files) this.evidence.add(evidenceKey(f.path));
        return { content: [{ type: 'text', text: formatSearchResult(query, result) }] };
      }
      return { content: [{ type: 'text', text: `未知工具: ${name}` }], isError: true };
    });

    return server;
  }

  private readBody(req: http.IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        try {
          resolve(raw ? JSON.parse(raw) : undefined);
        } catch (e) {
          reject(e);
        }
      });
      req.on('error', reject);
    });
  }
}
