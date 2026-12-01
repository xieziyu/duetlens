/** 授权后的真实模型 smoke：仅自建临时仓库与 MCP，不接触用户审核或安装版数据库。 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AgyAgent } from '../src/backend/agent/agy/agy-agent';
import { DuetlensMcpServer } from '../src/backend/mcp/duetlens-mcp-server';
import type { AgentEvent } from '../src/shared/agent-events';

async function main() {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'duetlens-agy-live-'));
  const source = 'export function discount(total, percent) {\n  return total - percent;\n}\n';
  await writeFile(path.join(cwd, 'price.js'), source);
  const diff = 'diff --git a/price.js b/price.js\nnew file mode 100644\n--- /dev/null\n+++ b/price.js\n@@ -0,0 +1,3 @@\n+' + source.trimEnd().split('\n').join('\n+') + '\n';
  const mcp = new DuetlensMcpServer({ getDiff: () => diff, getFile: file => { assert.equal(file, 'price.js'); return source; } });
  const tools: string[] = [];
  mcp.on('tool-call', name => tools.push(name));
  const options = { bridgePath: path.resolve('src/backend/agent/agy/mcp-stdio.cjs') };
  let agent = new AgyAgent(options);
  const events: AgentEvent[] = [];
  const run = async (id: string, text: string) => {
    const completed = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => { off(); reject(new Error('agy live turn timed out')); }, 120000);
      const off = agent.streamEvents(event => {
        events.push(event);
        if (event.kind === 'turn-completed' || event.kind === 'turn-failed') {
          clearTimeout(timeout); off();
          if (event.kind === 'turn-failed') reject(new Error(event.error)); else resolve();
        }
      });
    });
    await agent.sendMessage(id, text); await completed;
  };
  try {
    const url = await mcp.listen();
    const settings = { cwd, mcpUrl: url, mcpToken: mcp.token, model: 'gemini-4-neon-low', baseInstructions: '你是只读代码审核员。只能通过 Duetlens MCP 获取审核版本和回传 finding，不得执行命令、写源码或委派其他 agent。回复与 finding 使用简体中文。每次回复结尾加 AGY_RO_PROBE。' };
    const handle = await agent.startConversation(settings);
    console.log('agy live: official ACP session and MCP handshake ready');
    if (process.argv.includes('--cancel-only')) {
      let timer: NodeJS.Timeout | undefined;
      let off = () => {};
      const firstTool = new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('No tool activity before cancel')), 45000);
        off = agent.streamEvents(event => {
          events.push(event);
          if (event.kind === 'tool-call') resolve();
          if (event.kind === 'turn-failed') reject(new Error(event.error));
        });
      });
      try {
        const id = await agent.sendMessage(handle.conversationId, '请先调用 get_diff，再逐项详细核查 price.js 的计算逻辑并读取相关源码。只读审核，不要修改文件。');
        await firstTool;
        await agent.interrupt(handle.conversationId, id);
        assert(events.some(event => event.kind === 'turn-completed' && event.turnId === id));
        assert(!events.some(event => event.kind === 'turn-failed'));
        assert.equal(await readFile(path.join(cwd, 'price.js'), 'utf8'), source);
        console.log('PASS: actual agy prompt cancelled after first tool activity; source unchanged');
      } finally { clearTimeout(timer); off(); }
      return;
    }
    await run(handle.conversationId, '请用 get_diff 与 read_file 工具审核 price.js。需求是按百分比打折。确认计算错误后，调用 report_finding 上报恰好一条 severity=medium 的问题，锚定 price.js 第2行，并简短回复。不要修改代码。记住这次测试标记：折扣试验731。');
    assert(mcp.findings.length > 0, 'must report a real MCP finding');
    assert(tools.includes('get_diff') && tools.includes('report_finding'));
    assert(events.filter(event => event.kind === 'message-delta').map(event => event.text).join('').includes('AGY_RO_PROBE'), 'system instructions must reach the model');
    assert.equal(await readFile(path.join(cwd, 'price.js'), 'utf8'), source);
    console.log('agy live: MCP finding received, system instructions applied, source unchanged');
    agent.dispose(); agent = new AgyAgent(options);
    const resumed = await agent.resumeConversation({ ...settings, conversationId: handle.conversationId });
    assert.equal(resumed.conversationId, handle.conversationId);
    events.length = 0;
    await run(resumed.conversationId, '只回复上一轮测试标记，不要重新上报 finding。');
    const reply = events.filter(event => event.kind === 'message-delta').map(event => event.text).join('');
    assert(reply.includes('731'), 'resumed session must retain conversation context');
    assert.equal(await readFile(path.join(cwd, 'price.js'), 'utf8'), source);
    console.log('PASS: real agy review, MCP finding, system instructions and loaded conversation context');
  } finally {
    agent.dispose(); await mcp.close(); await rm(cwd, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
