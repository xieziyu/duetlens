# agy 审核

通过本机官方 `agy acp` 的 ACP v1 stdio 接口接入。使用 CLI 的正常登录和模型权限，不转发账号凭证，不修改 CLI；只开放官方返回的普通 Gemini 模型。第三方模型的 ACP 客户端限制按 Google 官方说明执行。

## 只读边界

仅在 macOS 上启用。启动前用真实内核沙箱验证写入会被拒绝，然后在同一策略下启动 agy 及其子进程：所有文件写入默认禁止，仅允许专用状态目录 `~/.gemini/duetlens-acp` 与本进程的临时目录。被审目录与这两处重叠时拒绝启动。专用配置也禁止原生文件、命令和网页操作；默认自定义工具关闭。客户端不提供 ACP 文件系统或终端能力。

反向授权只对当前会话、Duetlens 已声明的 MCP 工具提供一次性许可；未知操作、写入和其他会话一律拒绝。工具调用仍由原有 MCP 服务校验，因此本地/远端快照隔离、finding 提案与落库规则不变。

## 工具和会话

使用独立的 stdio MCP helper，复用 pi 已有的本机认证工具桥；工具定义取自实际 MCP 服务，令牌只进入 helper 的环境变量，不写命令行。helper 在当前会话列出实际工具后才允许开始审核。打包时 helper 作为独立资源复制，避免外部 Node 读取 asar。

每次复审仍创建新会话；追问通过 `session/load` 恢复原会话并重新注入当前工具端点与审核指令。取消等待当前 prompt 的终态；超时释放整个进程组，避免残留 worker 继续运行。空结果和 RPC 失败不会报告成功。未上报的 token 用量不估算。

## 验证

- `scripts/spike-agy.ts`：零模型调用，覆盖真实沙箱写入拒绝、会话授权隔离、失败、串行、取消和续接。
- `scripts/spike-agy-live.ts`：自建临时代码与真实 agy，验证实际 MCP finding、审核指令和恢复后的对话上下文。
- `scripts/spike-agents.ts agy`：实际 ReviewManager → AgyAgent → MCP → SQLite 链路，以及新 manager 恢复后的追问。会调用模型；仅在获授权时运行。

官方协议说明：<https://antigravity.google/docs/ide/extensions/acp>。
