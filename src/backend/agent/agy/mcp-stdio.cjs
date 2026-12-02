/* agy 侧 stdio MCP：只转发父进程已声明的 Duetlens 工具，无文件或终端操作。 */
const readline = require('node:readline');
const endpoint = process.env.DUETLENS_PI_ENDPOINT;
const token = process.env.DUETLENS_PI_TOKEN;
if (!endpoint || !token || !/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint)) process.exit(1);
let tools;
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
async function call(route, payload) {
  const response = await fetch(endpoint + route, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error('Duetlens tool bridge unavailable');
  return response.json();
}
async function getTools() {
  if (!tools) { tools = (await call('/pi/tools', {})).tools; await call('/pi/handshake', { activeTools: tools.map(tool => tool.name) }); }
  return tools;
}
async function handle(message) {
  if (message.id === undefined) return;
  try {
    let result;
    switch (message.method) {
      case 'initialize': result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'duetlens', version: process.env.DUETLENS_APP_VERSION || 'unknown' } }; break;
      case 'ping': result = {}; break;
      case 'tools/list': result = { tools: await getTools() }; break;
      case 'resources/list': result = { resources: [] }; break;
      case 'resources/templates/list': result = { resourceTemplates: [] }; break;
      case 'tools/call':
        if (!(await getTools()).some(tool => tool.name === message.params?.name)) throw new Error('Unknown review tool');
        result = await call('/pi/call', { name: message.params.name, arguments: message.params.arguments ?? {} }); break;
      default: send({ id: message.id, error: { code: -32601, message: 'Unsupported MCP method' } }); return;
    }
    send({ id: message.id, result });
  } catch { send({ id: message.id, error: { code: -32603, message: 'Duetlens tool bridge failed' } }); }
}
let chain = Promise.resolve();
readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  if (Buffer.byteLength(line) > 2 * 1024 * 1024) return process.exit(1);
  let message;
  try { message = JSON.parse(line); } catch { return process.exit(1); }
  chain = chain.then(() => handle(message));
});
