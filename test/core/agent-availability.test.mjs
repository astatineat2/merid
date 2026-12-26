import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EXTERNAL_AGENTS,CONNECTIVITY_TTL_MS as ttl,computeAgentAvailability as availability,readConnectivity,probeConnectivity,resolveEffectiveLanes} from '../../core/agent-availability.mjs';
import {atomicJson} from '../../core/task-store.mjs';
import {normalizeWorkflow} from '../../core/workflow-engine.mjs';
import {createMcpRuntime,TOOLS} from '../../hosts/mcp-server.mjs';

async function temp(t){const home=await mkdtemp(join(tmpdir(),'warp-probe-'));t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50}));return home;}
const cachePath=home=>join(home,'connectivity.json');
const answered={status:'answered',answer:'warp-ok'};
const failed={status:'fail',reason:'不可用'};

test('availability distinguishes installation, fresh evidence and unknown; TTL boundary is inclusive',async t=>{
  const home=await temp(t),now=2*ttl;
  assert.deepEqual(EXTERNAL_AGENTS,['codex','claude','dsh']);assert.ok(Object.isFrozen(EXTERNAL_AGENTS));assert.equal(ttl,1800000);
  assert.deepEqual(await readConnectivity(home),{checkedAt:null,ttlMs:ttl,agents:{}});
  const health={codex:{appServerAvailable:false,error:'bad sk-hidden'},claude:{available:true},dsh:{headlessAvailable:false},agy:{available:false}};
  const cold=availability({health});assert.equal(cold.testedExternalCount,0);assert.equal(cold.failedExternalCount,3);assert.equal(cold.agents.claude.status,'installed');assert.equal(cold.agents.gemini.selectable,false);
  const empty=availability();assert.equal(empty.agents.codex.status,'untested');assert.equal(empty.agents.gemini.label,'未测试');assert.deepEqual(empty.agents.host,{status:'ok',verified:true,autoDispatchEligible:true,selectable:true,glyph:'●',label:'本地',latencyMs:null,reason:null,checkedAt:null});
  await atomicJson(cachePath(home),{checkedAt:ttl,ttlMs:ttl,agents:{codex:{ok:true,checkedAt:ttl},claude:{ok:true,checkedAt:ttl,latencyMs:7,observedModel:'m'},dsh:{ok:false,checkedAt:ttl-1}}});
  const connectivity=await readConnectivity(home,{now});assert.equal(connectivity.agents.dsh.stale,true);assert.equal(connectivity.agents.claude.stale,false);
  const a=availability({health,connectivity,now});assert.equal(a.agents.codex.label,'未安装');assert.doesNotMatch(a.agents.codex.reason,/sk-hidden/);assert.equal(a.testedExternalCount,2);assert.equal(a.connectedExternalCount,1);assert.equal(a.agents.claude.observedModel,'m');assert.equal(a.agents.claude.latencyMs,7);assert.equal(a.allExternalUnavailable,false);
  const expired=availability({health,connectivity,now:now+1});assert.equal(expired.agents.claude.status,'installed');assert.equal(expired.testedExternalCount,0);
  assert.equal(availability({connectivity:{ttlMs:1,agents:{claude:{checkedAt:'1',ok:true}}},now:1}).agents.claude.status,'untested');
});

test('parallel read-only probes are deduplicated and persist only bounded redacted evidence',async t=>{
  const home=await temp(t),calls=[],gate=Promise.withResolvers();
  const adapters=Object.fromEntries(EXTERNAL_AGENTS.map(name=>[name,{async run(scope,args){calls.push({scope,args,name});if(calls.length===3)gate.resolve();await gate.promise;if(name==='dsh')throw Error('sk-hidden '+ 'x'.repeat(300));return name==='claude'?{...answered,answer:'wrong'}:{...answered,observedModel:'sk-model',costUsd:4};}}]));
  const p=await probeConnectivity({home,adapters,agents:[...EXTERNAL_AGENTS,'claude'],timeoutMs:1000,now:500});assert.equal(p.expectedCalls,3);assert.equal(p.results.codex.ok,true);assert.equal(p.results.claude.ok,false);assert.equal(p.results.dsh.ok,false);assert.ok(p.results.dsh.error.length<=160);assert.equal(p.availability.testedExternalCount,3);
  for(const {scope,args,name} of calls){assert.equal(scope,'connectivity-probe');assert.equal(args.prompt,'Reply with exactly: WARP-OK');assert.equal(args.slot,'probe');if(name==='codex'){assert.equal(args.mode,'ask');assert.equal(args.ephemeral,true);}if(name==='claude'){assert.equal(args.cwd,tmpdir());assert.equal(args.readOnly,true);}if(name==='dsh'){assert.equal(args.profile,'headless');assert.equal(args.permissionMode,'read-only');}}
  assert.doesNotMatch(await readFile(cachePath(home),'utf8')+JSON.stringify(p),/sk-hidden|sk-model|costUsd|wrong/);
});

test('probes validate the entire model map before dispatch and persist requested models separately',async t=>{
  const home=await temp(t),calls=[];
  const adapters=Object.fromEntries(EXTERNAL_AGENTS.map(agent=>[agent,{run(_scope,options){
    calls.push([agent,options.model,Object.hasOwn(options,'model')]);return {...answered,observedModel:'relay-id'};
  }}]));
  for(const models of [null,[],new Date(),Object.create({codex:'inherited'}),'model',{host:'wrong'},{claude:123},{dsh:'bad\nmodel'},{codex:'a'.repeat(81)}]){
    await assert.rejects(probeConnectivity({home,adapters,agents:['codex'],models}),{status:400});
  }
  assert.deepEqual(calls,[]);
  await assert.rejects(readFile(cachePath(home)),{code:'ENOENT'});
  await probeConnectivity({home,adapters,models:{codex:'gpt-test',claude:' auto ',dsh:null}});
  assert.deepEqual(calls,[['codex','gpt-test',true],['claude',undefined,false],['dsh',undefined,false]]);
  const {agents}=JSON.parse(await readFile(cachePath(home),'utf8'));
  assert.equal(agents.codex.requestedModel,'gpt-test');assert.equal(agents.codex.observedModel,'relay-id');
  assert.equal(agents.claude.requestedModel,null);assert.equal(agents.dsh.requestedModel,null);
});

test('invalid subsets never call adapters; concurrent subset writes merge, skipped installs do not count calls',async t=>{
  const home=await temp(t),calls=[],adapters=Object.fromEntries(EXTERNAL_AGENTS.map(n=>[n,{run(){calls.push(n);return answered;}}]));
  for(const agents of [[],null,'claude',['agy'],['codex','host']])await assert.rejects(probeConnectivity({home,adapters,agents}));
  assert.deepEqual(calls,[]);const [skip]=await Promise.all([probeConnectivity({home,adapters,agents:['dsh'],health:{dsh:{available:false}},now:12}),probeConnectivity({home,adapters,agents:['codex','claude'],now:11})]);
  assert.equal(skip.expectedCalls,0);assert.equal(skip.results.dsh.latencyMs,0);assert.deepEqual(calls.sort(),['claude','codex']);const a=availability({connectivity:await readConnectivity(home),now:12});assert.equal(a.testedExternalCount,2);assert.equal(a.failedExternalCount,1);assert.equal(a.connectedExternalCount,2);
});

test('timeouts cancel the precise running receipt, tolerate stuck cancellation and isolate peers',async t=>{
  const home=await temp(t),cancelled=[],never=new Promise(()=>{});
  const adapters={codex:{run:()=>({status:'running',jobId:'j'}),status:()=>never,cancel:(...args)=>{cancelled.push(args);return never;}},claude:{run:()=>answered},dsh:{run:()=>({...answered,error:'refused'})}};
  const p=await probeConnectivity({home,adapters,timeoutMs:30});assert.deepEqual(cancelled,[['connectivity-probe','j']]);assert.equal(p.results.claude.ok,true);assert.equal(p.results.dsh.ok,false);assert.match(p.results.codex.error,/超时/);
});

test('only explicit failures degrade configured lanes; original assignments are preserved',()=>{
  const w=normalizeWorkflow(),original=structuredClone(w);let e=resolveEffectiveLanes(w,null);assert.equal(e.banner,null);assert.equal(e.anyDegraded,false);
  e=resolveEffectiveLanes(w,{agents:{codex:failed}});assert.equal(e.lanes.builder.effectiveAgent,'host');assert.equal(e.lanes.builder.effectiveModel,'auto');assert.equal(e.lanes.builder.originalAgent,'codex');assert.equal(e.lanes.builder.originalModel,w.lanes.builder.model);assert.equal(e.lanes.advisor1.degraded,false);assert.equal(e.singleHostMode,false);assert.ok(e.banner);assert.deepEqual(w,original);
});

test('MCP and app share cached status, advice exclusion, effective rehearsals and draft selection',async t=>{
  const home=await temp(t),health={claude:{available:true},codex:{available:true},dsh:{available:true}},calls=[];
  const adapters=Object.fromEntries(EXTERNAL_AGENTS.map(agent=>[agent,{health:()=>health[agent],run(scope){calls.push([scope,agent]);if(scope==='handoff-draft')return {...answered,answer:'{"goal":"接力","next_action":"复核"}'};return {...answered,answer:agent==='codex'?'WARP-OK':'wrong'};}}]));
  adapters.agy={health:()=>null};
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home},adapters});
  const original=rt.callTool;rt.callTool=(name,args)=>args.action==='health'?health:original(name,args);
  const mcp=(action,a={})=>rt.callTool('agent_orchestrate',{action,...a}),app=(action,a={})=>rt.callTool('app_console_action',{action,...a});
  for(const name of ['agent_orchestrate','app_console_action']){const schema=TOOLS.find(t=>t.name===name).inputSchema.properties;assert.ok(schema.action.enum.includes('connectivity_probe'));assert.deepEqual(schema.agents.items.enum,[...EXTERNAL_AGENTS,'gemini']);}
  assert.equal((await mcp('connectivity_status')).agentAvailability.testedExternalCount,0);
  assert.equal((await rt.callTool('app_console_state',{})).effectiveLanes.anyDegraded,false);assert.deepEqual(calls,[]);
  await assert.rejects(app('connectivity_probe',{agents:[]}));await assert.rejects(mcp('connectivity_probe',{agents:['agy']}));assert.deepEqual(calls,[]);
  assert.equal((await app('connectivity_probe',{agents:['claude','claude']})).expectedCalls,1);
  assert.equal((await mcp('collab_advice',{userText:'跨模块架构选型',conversationId:'one'})).recommend,'none');
  const external=await mcp('connectivity_probe',{agents:['dsh','codex'],models:{codex:'gpt-requested'}});
  assert.equal(external.expectedCalls,2);assert.equal(external.results.codex.requestedModel,'gpt-requested');
  const status=await mcp('connectivity_status'),state=await rt.callTool('app_console_state',{});
  assert.deepEqual(Object.keys(status).sort(),['agentAvailability','connectivity']);assert.deepEqual(status.connectivity,state.connectivity);assert.deepEqual(status.agentAvailability,state.agentAvailability);
  assert.equal(state.effectiveLanes.lanes.advisor1.effectiveAgent,'host');assert.equal(state.workflow.lanes.advisor1.agent,'claude');
  const plan=await app('workflow_dry_run',{workflow:{activePreset:'dual'}});assert.ok(plan.degraded);assert.equal(plan.phases.find(p=>p.id==='propose').advisors[0].agent,'host');
  assert.equal((await mcp('collab_advice',{userText:'跨模块架构选型',conversationId:'two'})).recommend,'none');assert.equal(calls.length,3);
  const dir=join(home,'.gemini','antigravity','brain','case-1','.system_generated','logs');await mkdir(dir,{recursive:true});await writeFile(join(dir,'transcript.jsonl'),JSON.stringify({type:'USER_INPUT',content:'梳理跨模块架构'}));
  await assert.rejects(app('handoff_ai_draft',{source:'agy',id:'case-1',agent:'dsh'}),/不可用/);
  const draft=await app('handoff_ai_draft',{source:'agy',id:'case-1'});assert.equal(draft.meta.generatorAgent,'codex');assert.deepEqual(calls.slice(3),[['handoff-draft','codex']]);
});

test('single-host mode counts all four external agents and exits when one result expires',()=>{
  const now=100,entries=Object.fromEntries([...EXTERNAL_AGENTS,'gemini'].map((name,i)=>[name,{ok:false,latencyMs:11,error:'denied sk-hidden',checkedAt:now+i}]));
  const snapshot=at=>availability({now:at,connectivity:{ttlMs:5,checkedAt:102,agents:entries}});
  const a=snapshot(105);assert.equal(a.allExternalUnavailable,true);assert.equal(a.testedExternalCount,4);assert.equal(a.connectedExternalCount,0);assert.equal(a.failedExternalCount,4);
  assert.deepEqual(a.agents.codex,{status:'fail',verified:false,autoDispatchEligible:false,selectable:false,glyph:'⊘',label:'未连接',latencyMs:11,reason:'denied [REDACTED]',checkedAt:100});
  const plan=resolveEffectiveLanes(normalizeWorkflow(),a);assert.equal(plan.singleHostMode,true);assert.equal(plan.review.effectiveAgent,'host');assert.match(plan.banner,/单主控/);
  const b=snapshot(106);assert.equal(b.allExternalUnavailable,false);assert.equal(b.testedExternalCount,3);assert.equal(b.agents.codex.selectable,true);assert.equal(b.agents.codex.status,'untested');
});

test('a late running receipt is cancelled without overwriting a newer probe',async t=>{
  const home=await temp(t),receipt=Promise.withResolvers(),cancelled=Promise.withResolvers();
  const older=await probeConnectivity({home,agents:['dsh'],now:100,timeoutMs:20,adapters:{dsh:{run:()=>receipt.promise,cancel:(scope,id)=>{if(id)cancelled.resolve([scope,id]);}}}});
  assert.equal(older.results.dsh.ok,false);assert.match(older.results.dsh.error,/超时/);
  await probeConnectivity({home,agents:['dsh'],now:105,adapters:{dsh:{run:()=>answered}}});
  receipt.resolve({status:'running',jobId:'late'});assert.deepEqual(await cancelled.promise,['connectivity-probe','late']);
  const retry=await probeConnectivity({home,agents:['dsh'],now:103,adapters:{dsh:{run:()=>({status:'failed',answer:'WARP-OK'})}}});
  assert.equal(retry.results.dsh.ok,false);const cached=await readConnectivity(home,{now:106});assert.equal(cached.checkedAt,105);assert.equal(cached.agents.dsh.ok,true);assert.equal(cached.agents.dsh.checkedAt,105);
});

test('cold status stays read-only when one installation lookup stalls and another throws', {timeout:3000},async t=>{
  const home=await temp(t),run=assert.fail;
  const adapters={codex:{run,health:()=>new Promise(()=>{})},dsh:{run,health:()=>{throw Error('lookup interrupted');}},claude:{run,health:()=>({available:false})}};
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home},adapters});
  const {agentAvailability:a}=await rt.callTool('agent_orchestrate',{action:'connectivity_status'});
  assert.equal(a.agents.codex.status,'untested');assert.equal(a.agents.dsh.status,'untested');assert.equal(a.agents.claude.status,'fail');assert.equal(a.testedExternalCount,0);
  await assert.rejects(readFile(cachePath(home)),{code:'ENOENT'});
});
