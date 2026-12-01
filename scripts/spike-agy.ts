/** 零模型调用：真实 macOS 沙箱 + 假 ACP 执行端，覆盖只读、授权、取消及归属。 */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AgyAgent, agyPermissionDecision } from '../src/backend/agent/agy/agy-agent';
import { setToolPath } from '../src/backend/config/tool-paths';
import type { AgentEvent } from '../src/shared/agent-events';

async function main() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'duetlens-agy-test-'));
  const cwd = path.join(root, 'repo'); await mkdir(cwd);
  const profileName = 'duetlens-test-' + path.basename(root);
  const profile = path.join(os.homedir(), '.gemini', profileName);
  const executable = path.join(root, 'fake-agy');
  await writeFile(path.join(cwd, 'source.ts'), 'original');
  await writeFile(executable, `#!/usr/bin/env node
const fs=require('node:fs');const readline=require('node:readline');let pending;
const sid='test-session';const send=m=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n');
readline.createInterface({input:process.stdin}).on('line',line=>{
const m=JSON.parse(line);const reply=result=>send({id:m.id,result});
switch(m.method){
case 'initialize':return reply({protocolVersion:1,agentInfo:{name:'Antigravity ACP Server'},agentCapabilities:{loadSession:true,_meta:{antigravity:{systemPrompt:{append:true}}}}});
case 'session/new':case 'session/load':return reply({sessionId:sid,modes:{currentModeId:'default',availableModes:[{id:'default'}]},models:{currentModelId:'gemini-test-low',availableModels:[{modelId:'gemini-test-low',name:'Test'},{modelId:'claude-test',name:'Not supported'}]}});
case 'session/set_mode':return reply({});
case 'session/prompt':{
 const text=m.params.prompt[0].text;
 if(text==='long'){pending=m.id;return;}
 if(text==='quota')return send({id:m.id,error:{code:-32603,message:'429 quota exceeded'}});
 if(text!=='empty'){
 let blocked=false;try{fs.writeFileSync('source.ts','MUTATED')}catch{blocked=true}
 send({method:'session/update',params:{sessionId:'foreign-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'FOREIGN'}}}});
 send({method:'session/update',params:{sessionId:sid,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:blocked?'write-blocked':'UNSAFE'}}}});
 }
 return reply({stopReason:'end_turn'});
}
case 'session/cancel':if(pending){send({id:pending,result:{stopReason:'cancelled'}});pending=undefined;}return;
default:return send({id:m.id,error:{code:-32601,message:'unknown method'}});
}});
`, { mode: 0o700 });
  setToolPath('agy', executable);
  const options = { bridgePath: path.resolve('src/backend/agent/agy/mcp-stdio.cjs'), profileName };
  let agent = new AgyAgent(options);
  const events: AgentEvent[] = [];
  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!condition()) { if (Date.now() > deadline) throw new Error('agy fixture timed out'); await new Promise(resolve => setTimeout(resolve, 10)); }
  };
  try {
    const allowed = new Set(['mcp_duetlens_report_finding']);
    const request = { sessionId: 'current', toolCall: { name: 'mcp_duetlens_report_finding', kind: 'other' }, options: [{ kind: 'allow_once', optionId: 'once' }, { kind: 'allow_always', optionId: 'always' }] };
    assert.deepEqual(agyPermissionDecision('session/request_permission', request, 'current', allowed), { outcome: { outcome: 'selected', optionId: 'once' } });
    for (const params of [{ ...request, sessionId: 'old' }, { ...request, toolCall: { name: 'write_file', kind: 'edit', title: 'Run mcp_duetlens_report_finding' } }, { ...request, toolCall: { name: 'mcp_other_tool', kind: 'other' } }, { ...request, toolCall: { ...request.toolCall, kind: 'edit' } }]) assert.deepEqual(agyPermissionDecision('session/request_permission', params, 'current', allowed), { outcome: { outcome: 'cancelled' } });
    assert.throws(() => agyPermissionDecision('terminal/create', {}, 'current', allowed));
    const handle = await agent.startConversation({ cwd, baseInstructions: 'Read only' });
    assert.equal(agent.models.length, 1, 'only supported Gemini models');
    agent.streamEvents(event => events.push(event));
    await agent.sendMessage(handle.conversationId, 'review');
    await until(() => events.some(event => event.kind === 'turn-completed'));
    assert(events.some(event => event.kind === 'message-delta' && event.text === 'write-blocked'));
    assert(!events.some(event => event.kind === 'message-delta' && event.text === 'FOREIGN'));
    assert.equal(await readFile(path.join(cwd, 'source.ts'), 'utf8'), 'original');
    events.length = 0;
    await agent.sendMessage(handle.conversationId, 'empty'); await until(() => events.some(event => event.kind === 'turn-failed'));
    events.length = 0;
    await agent.sendMessage(handle.conversationId, 'quota'); await until(() => events.some(event => event.kind === 'turn-failed'));
    assert(events.some(event => event.kind === 'turn-failed' && event.errorKind === 'usage-limit'));
    events.length = 0;
    const turn = await agent.sendMessage(handle.conversationId, 'long');
    await agent.interrupt(handle.conversationId, 'old-turn');
    assert(!events.some(event => event.kind === 'turn-completed'));
    await assert.rejects(agent.sendMessage(handle.conversationId, 'busy'), /上一轮/);
    await agent.interrupt(handle.conversationId, turn);
    assert(events.some(event => event.kind === 'turn-completed' && event.turnId === turn));
    agent.dispose(); agent = new AgyAgent(options);
    assert.equal((await agent.resumeConversation({ cwd, conversationId: handle.conversationId })).conversationId, handle.conversationId);
    console.log('PASS: native write denial, permission isolation, supported models, empty/quota failure, serial turns, scoped cancellation, resume');
  } finally {
    agent.dispose(); setToolPath('agy', null);
    await new Promise(resolve => setTimeout(resolve, 1700));
    await rm(root, { recursive: true, force: true }); await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
