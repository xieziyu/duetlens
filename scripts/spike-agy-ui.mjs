/** 隔离 renderer：agy 可选、默认模型独立保存、发起参数与设置区。 */
import { build } from 'esbuild';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
const require = createRequire(import.meta.url);
const directory = await mkdtemp(path.join(os.tmpdir(), 'duetlens-agy-ui-'));
try {
  await build({ stdin: { contents: `
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
import {EntryScreen} from './src/renderer/screens/EntryScreen';
import {SettingsScreen} from './src/renderer/screens/SettingsScreen';
import {SettingsProvider} from './src/renderer/settings/SettingsProvider';
import {installPreviewApi} from './src/renderer/preview/fixtures';
import {DEFAULT_UI_SETTINGS} from './src/shared/domain';
import './src/renderer/index.css';
installPreviewApi();
const api=window.duetlens;window.starts=[];
api.ui.getSettings=async()=>({...DEFAULT_UI_SETTINGS,defaultSource:'local-branch',lastRepoPath:'/fixture',defaultAgent:'agy',agyDefaultModel:'gemini-test-low',defaultModel:'codex-saved',piDefaultModel:'pi-saved'});
api.checkEnvironment=async()=>({codex:{status:'ok',version:'1'},appServer:{status:'ok'},pi:{status:'ok',ready:'ok'},agy:{status:'ok',version:'1.5.18'},gh:{status:'ok'}});
api.agent.listModels=async agent=>[{id:agent==='agy'?'gemini-test-low':agent+'-saved',model:agent==='agy'?'gemini-test-low':agent+'-saved',displayName:agent+' test',isDefault:true}];
api.source.inspectRepo=async()=>({repoPath:'/fixture',isGit:true,mode:'local',head:'main'});
api.source.listLocalBranches=async()=>({base:'main',detectedBase:'main',baseCandidates:['main'],branches:[{name:'feature',isHead:true,ahead:1,updatedAt:1,subject:'fixture'}]});
api.review.start=async input=>{window.starts.push(input);return {id:'started'}};
function Demo(){const [settings,show]=useState(false);window.showSettings=()=>show(true);return <SettingsProvider>{settings?<SettingsScreen onOpenPrompt={()=>{}}/>:<EntryScreen onOpenReview={()=>{}}/>}</SettingsProvider>}
createRoot(document.getElementById('root')).render(<Demo/>);
`, loader: 'tsx', resolveDir: process.cwd() }, outfile: path.join(directory, 'renderer.js'), bundle: true, platform: 'browser', jsx: 'automatic', loader: { '.svg': 'text' }, define: { __APP_VERSION__: '"test"' } });
  await writeFile(path.join(directory, 'index.html'), '<!doctype html><link rel="stylesheet" href="renderer.css"><div id="root"></div><script src="renderer.js"></script>');
  await writeFile(path.join(directory, 'main.cjs'), `
const {app,BrowserWindow}=require('electron');const assert=require('node:assert/strict');
app.setPath('userData',${JSON.stringify(path.join(directory, 'profile'))});
app.whenReady().then(async()=>{const win=new BrowserWindow({show:false,width:1400,height:1000});
const js=code=>win.webContents.executeJavaScript(code);const wait=ms=>new Promise(r=>setTimeout(r,ms));
const until=async code=>{for(let i=0;i<150;i++){if(await js(code))return;await wait(30)}throw Error('Timed out '+code)};
try{await win.loadFile(${JSON.stringify(path.join(directory, 'index.html'))});
await until('[...document.querySelectorAll("select")].some(e=>e.value==="agy")');
assert(await js('[...document.querySelectorAll("option")].some(e=>e.value==="gemini-test-low")'));
await until('document.querySelector(".gobtn")&&!document.querySelector(".gobtn").disabled');
await js('document.querySelector(".gobtn").click()');await until('window.starts.length===1');
assert.equal(await js('window.starts[0].agent'),'agy');assert.equal(await js('window.starts[0].model'),'gemini-test-low');
assert.equal(await js('window.starts[0].source'),'local-branch');
await js('window.showSettings()');await until('document.querySelector("[data-sec=agy] select")?.value==="gemini-test-low"');
assert.equal(await js('document.querySelector("[data-sec=agy] select").value'),'gemini-test-low');
assert(await js('document.querySelector("[data-sec=agy]").textContent.includes("macOS")'));
console.log('PASS: agy entry choice, independent default model, local scan input and settings section');win.destroy();app.exit(0);
}catch(e){console.error(e);win.destroy();app.exit(1)}});
`);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const status = await new Promise((resolve, reject) => { const child = spawn(require('electron'), [path.join(directory, 'main.cjs')], { env, stdio: 'inherit' }); child.on('exit', resolve); child.on('error', reject); });
  if (status !== 0) throw new Error('agy renderer test failed');
} finally { await rm(directory, { recursive: true, force: true }); }
