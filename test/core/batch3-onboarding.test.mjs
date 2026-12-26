import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {declinesCollab,evaluateLongRunSuggestion,isBuildStartIntent} from '../../core/collab-advisor.mjs';
import {normalizeWorkflow} from '../../core/workflow-engine.mjs';
import {consoleOperations} from '../../hosts/console-operations.mjs';
import {resource,createConsoleHandler} from '../../hosts/app-console.mjs';
import * as ui from '../../hosts/mcp-app/src/ui.js';
import {doctor} from '../../scripts/doctor.mjs';
import {DesktopClient} from '../../adapters/codex-desktop-ipc/desktop-client.mjs';

const source=path=>readFile(new URL('../../'+path,import.meta.url),'utf8');
test('short approvals inherit a multi-batch plan without turning discussion into dispatch',async()=>{
  const workflow=normalizeWorkflow({});
  const suggest=(userText,options={})=>evaluateLongRunSuggestion({workflow,hostKey:'antigravity',userText,...options});
  for(const text of ['行，Batch 0 开始','第 0 批开始','分批推进','按计划开始','按你的计划进行','Batch 2 开始']){
    assert.ok(isBuildStartIntent(text),text);
    assert.equal(suggest(text,{recentUserTexts:['按 Batch 0、Batch 1、Batch 2 分别处理']})?.command,'/goal');
    assert.ok(suggest(text,{batchCount:3}));
  }
  for(const text of ['单文件小修','如果 Batch 0 开始会怎样','建议后续开工时按计划开始','计划明天开始实现',
    '先别开工','等等，先别开工，先讨论一下','暂停一下，别开始实现','如果现在开工会怎样','假设一下，按计划开始会怎样']){
    assert.equal(isBuildStartIntent(text),false,text);
    assert.equal(suggest(text,{batchCount:3,recentUserTexts:['按 Batch 0、Batch 1、Batch 2 分别处理']}),null,text);
  }
  for(const text of ['先别开始','不对','好的']){
    assert.equal(suggest(text,{batchCount:3}),null,text);
  }
  for(const text of ['不要用多模型，按计划开始','别用其他代理，按计划开始','不要把任务交给其他代理，按计划开始']){
    assert.equal(declinesCollab(text),true,text);
    assert.equal(suggest(text,{batchCount:3,recentUserTexts:['按 Batch 0、Batch 1、Batch 2 分别处理']}),null,text);
  }
  assert.doesNotMatch(await source('hosts/mcp-app/src/template.html'),/5\.6\.2|5\.6\.3/);
  assert.equal(suggest('按计划开始',{batchCount:1}),null);
  assert.equal(suggest('按计划开始',{recentUserTexts:['检查第 3 批的说明']}),null);
  assert.equal(suggest('如果方案分三批呢',{batchCount:3}),null);
  assert.equal(suggest('/goal 分批推进',{batchCount:3}),null);
  assert.equal(suggest('分批推进',{declined:true}),null);
});

test('clipboard operation validates payload, never echoes it and advertises permission',async()=>{
  const seen=[],runtime={copyClipboard:async text=>{seen.push(text);return true}};
  const handle=createConsoleHandler(runtime);
  const copy=params=>handle('app_console_action',{action:'copy_clipboard',...params});
  const text='中'.repeat(16384);
  assert.deepEqual(await copy({text}),{copied:true});
  for(const input of [{text:2},{text:text+'!'}, {},{text:'x',other:true}])await assert.rejects(copy(input));
  assert.deepEqual(seen,[text]);
  assert.deepEqual(resource._meta.ui.permissions.clipboardWrite,{});
  assert.deepEqual(await consoleOperations({}).get('copy_clipboard')({text:'ok'}),{copied:false});
});

test('copy prefers browser then backend, otherwise leaves a selected read-only dialog',async t=>{
  const calls=[],elements={};
  const api=async(action,args)=>{calls.push([action,args]);return {copied:true}};
  const original=Object.getOwnPropertyDescriptor(globalThis,'navigator');
  t.after(()=>{Object.defineProperty(globalThis,'navigator',original);delete globalThis.document});
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{clipboard:{writeText:async text=>calls.push(text)}}});
  assert.equal(await ui.copyTextWithFallback('first',{api}),true);
  navigator.clipboard.writeText=async()=>{throw Error('denied')};
  assert.equal(await ui.copyTextWithFallback('second',{api}),true);
  assert.deepEqual(calls,['first',['copy_clipboard',{text:'second'}]]);
  globalThis.document={body:{append(){}},createElement:tag=>elements[tag]={append(){},showModal(){this.open=true},focus(){this.focused=true},select(){this.selected=true}}};
  assert.equal(await ui.copyTextWithFallback('/goal continue',{api:async()=>({copied:false})}),false);
  assert.ok(elements.dialog.open&&elements.textarea.readOnly&&elements.textarea.focused&&elements.textarea.selected);
  assert.equal(elements.textarea.value,'/goal continue');
});

test('runtime panel is private by default and all copy controls use the common helper',async()=>{
  const template=await source('hosts/mcp-app/src/template.html');
  assert.match(template,/当前运行环境与目录[\s\S]*?id="hideLocalPaths" checked/);
  for(const name of ['app','workflow','launch','desktop-control','run-ui']){
    const code=await source(`hosts/mcp-app/src/${name}.js`);
    assert.match(code,/copyTextWithFallback/);
    assert.doesNotMatch(code,/navigator\.clipboard|innerHTML/);
  }
});

test('desktop B is opt-in for diagnostics and rejects unsupported native connections',async()=>{
  let probes=0;
  const options={desktop:{health:async()=>{probes++;return {}}},locate:async()=>({available:false}),invoke:async()=>''};
  await doctor(options);
  assert.equal(probes,0);
  await doctor({...options,config:{enableDesktopIpc:true}});
  assert.equal(probes,1);
  const client=new DesktopClient({platform:'linux'});
  await assert.rejects(client.transport(),/仅支持 Windows.*通道 A/);
  await assert.rejects(client.call('list_threads',{}),/仅支持 Windows.*通道 A/);
});

test('public onboarding and the installed skill describe the same operating boundaries',async()=>{
  const readme=await source('README.md'),guide=await source('docs/TROUBLESHOOTING.md');
  for(const term of ['English Summary','Apache-2.0','SECURITY.md','THIRD_PARTY_NOTICES.md','installation.json','TROUBLESHOOTING.md'])assert.ok(readme.includes(term),term);
  for(const term of ['core.hooksPath','--trust-tests','--purge-state','MCP Manager','effort','通道 B'])assert.ok(guide.includes(term),term);
  assert.match(await source('skills/codex-dual-bridge/SKILL.md'),/Batch 0 开始.*\/goal.*batches/);
});
