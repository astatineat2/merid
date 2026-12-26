import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposable,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {consoleOperations} from '../../hosts/console-operations.mjs';
import {createConsoleHandler} from '../../hosts/app-console.mjs';

async function fixture(t){
  const dir=await mkdtempDisposable(join(tmpdir(),'warp-model-'));t.after(()=>dir.remove());
  const home=dir.path,calls=[];
  const codex={models:async()=>['demo-a'],run:async(_,opts)=>{
    calls.push(opts);return {status:'answered',answer:'WARP-OK',observedModel:'demo-b'};
  }};
  const rt={home,configDir:home,config:{telemetryHome:home},adapters:{codex},callTool:async()=>{throw Error('unexpected general probe')}};
  const ops=consoleOperations(rt),app=createConsoleHandler(rt);
  return {codex,calls,home,ops,app,load:()=>ops.get('model_diagnostics')({agent:'codex'}),
    probe:(params={})=>ops.get('model_probe')({agent:'codex',model:'demo-a',acknowledged:true,...params})};
}

test('独立目录快照与本地参考分离，过期不代表不可用，拒绝非法或倒退的快照',async t=>{
  const {app,load,calls}=await fixture(t),agent='codex';
  const capturedAt=Date.now()-2*86400000;
  const save=params=>app('app_console_action',{action:'model_provider_import',agent,capturedAt,modelIds:['demo-a','demo-c','demo-a'],...params});
  assert.equal((await load()).provider,null);
  await save();
  const result=await load(); assert.deepEqual(result.provider,{capturedAt,stale:true,count:2});
  assert.equal(result.entries.find(e=>e.id==='demo-c').lastCall,null);
  assert.deepEqual(result.entries.find(e=>e.id==='demo-c').sources,['provider']);
  for(const params of [{modelIds:['sk-private']},{modelIds:[]},{agent:'host'},{capturedAt:Date.now()+60000},{capturedAt:capturedAt-1},{modelIds:['https://invalid']}])await assert.rejects(save(params));
  assert.deepEqual((await load()).provider,result.provider);assert.equal(calls.length,0);
});

test('单项探测独立于代理全局连通性，实际型号不符、未回传、失败、成功可区分',async t=>{
  const {probe,calls,codex,home,load,app}=await fixture(t);
  await writeFile(join(home,'connectivity.json'),'{}');
  for(const opts of [{acknowledged:false},{agent:'gemini'},{model:'auto'},{model:'--help'},{model:'sk-private'},{model:'a b'},{effort:'high'}])await assert.rejects(async()=>probe(opts));
  assert.equal(calls.length,0);
  const r=await app('app_console_action',{action:'model_probe',agent:'codex',model:'demo-a',acknowledged:true});
  assert.equal(r.probe.status,'mismatch');assert.equal(r.probe.observedModel,'demo-b');
  assert.equal(calls.length,1);assert.equal(calls[0].model,'demo-a');assert.equal(calls[0].effort,undefined);
  assert.deepEqual((await load()).entries.find(e=>e.id==='demo-a').lastProbe,r.probe);
  for(const [answer,status] of [[{status:'answered',answer:'WARP-OK'},'unknown'],[{status:'failed',error:'failed'},'failure'],[{status:'answered',answer:'WARP-OK',observedModel:'demo-a'},'match']]){
    codex.run=async()=>answer;assert.equal((await probe()).probe.status,status);
  }
  assert.equal(await readFile(join(home,'connectivity.json'),'utf8'),'{}');
});

test('同一型号并行点击只发送一次，失败不重试，目录刷新不触发推理',async t=>{
  const {load,probe,codex,ops}=await fixture(t);let count=0;
  const gate=Promise.withResolvers(),started=Promise.withResolvers();
  codex.run=async()=>{count++;started.resolve();await gate.promise;throw Error('timeout')};
  const first=probe();await started.promise;
  try{await assert.rejects(probe(),e=>e.status===409)}finally{gate.resolve()}
  assert.equal((await first).probe.status,'failure');
  await ops.get('model_catalog')({refresh:true});
  const r=await load();assert.ok(r.cliAt);assert.ok(r.entries.find(e=>e.id==='demo-a').sources.includes('cli'));
  assert.equal(count,1);
});

test('仅有失败记录的供应商型号可溯源，不进入岗位目录，快照不会改变工作流',async t=>{
  const {home,load,ops}=await fixture(t);
  const {RunLedger}=await import('../../core/run-ledger.mjs');
  await new RunLedger(home).append('failed',{type:'stage',agent:'codex',model:'upstream-only',at:Date.now()-1000,status:'failed'});
  await ops.get('model_provider_import')({agent:'codex',capturedAt:Date.now(),modelIds:['upstream-only']});
  const row=(await load()).entries.find(e=>e.id==='upstream-only');
  assert.equal(row.lastCall.status,'failure');assert.equal(row.lastCall.observedModel,null);
  assert.deepEqual(row.sources,['provider']);
  assert.ok(!(await ops.get('model_catalog')({})).modelCatalog.codex.models.includes(row.id));
});

test('诊断写操作受串行保护，可重新导入损坏的供应商快照',async t=>{
  const {MUTATING_OPERATIONS}=await import('../../hosts/console-routes.mjs');
  for(const action of ['model_diagnostics','model_probe','model_provider_import'])assert.ok(MUTATING_OPERATIONS.has(action));
  const {home,ops,load}=await fixture(t);
  await writeFile(join(home,'model-provider-codex.json'),'{');
  assert.ok((await load()).errors.length);
  await ops.get('model_provider_import')({agent:'codex',capturedAt:Date.now(),modelIds:['demo']});
  assert.equal((await load()).provider.count,1);
});

test('两个 Web 窗口同时确认只执行一次，重复点击不排队付费',{timeout:12000},async t=>{
  const {createConsoleServer}=await import('../../hosts/web-console/server.mjs');
  const {home,codex}=await fixture(t);
  const gate=Promise.withResolvers(),started=Promise.withResolvers();let sent=0;
  codex.run=async()=>{sent++;started.resolve();await gate.promise;return {status:'answered',answer:'WARP-OK',observedModel:'demo-a'}};
  const runtime={home,configDir:home,config:{telemetryHome:home},adapters:{codex}};
  const server=createConsoleServer({runtime});await server.start();t.after(()=>server.stop());
  const post=()=>fetch(new URL('/api/model/probe',server.url),{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${server.token}`},
    body:JSON.stringify({agent:'codex',model:'demo-a',acknowledged:true})});
  const first=post();await Promise.race([started.promise,first.then(r=>assert.fail('Unexpected status '+r.status))]);
  try{assert.equal((await post()).status,409)}finally{gate.resolve()}
  assert.equal((await (await first).json()).probe.status,'match');assert.equal(sent,1);
});
