import test from 'node:test';
import {configDirEnv} from '../../adapters/adapter-contract.mjs';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, mkdir, readdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {startWorkflowRun as start, updateWorkflowStep as update, finishWorkflowRun as finish,
  getWorkflowRun as get, getActiveWorkflowRun as active, listWorkflowRuns as list, pollWorkflowRun as poll} from '../../core/workflow-run.mjs';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {consoleOperations} from '../../hosts/console-operations.mjs';

async function fixture(t) {
  const home=await mkdtemp(join(tmpdir(),'warp-run-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  return home;
}
const opts={conversationId:'chat',goal:'Ship the feature'};
const background={visibility:'background',trustLevel:'L2'};
const dshBuilder={lanes:{builder:{agent:'dsh',model:'deepseek-v4.1-flash'}}};
const step=(r,id)=>r.steps.find(s=>s.nodeId===id);

async function completeRemaining(home,runId,except=[]) {
  for(const {nodeId,status} of (await get(home,runId)).steps){
    if(!except.includes(nodeId) && ['pending','running'].includes(status))
      await update(home,{runId,nodeId,status:'succeeded'});
  }
}

for(const state of ['failed','blocked','pending','running'])test(`finish protects verify=${state}`,async t=>{
  const home=await fixture(t),{runId}=await start(home,opts);
  await completeRemaining(home,runId,['verify']);
  const before=await update(home,{runId,nodeId:'verify',status:state,reason:'approval',error:state==='failed'?'tests failed':null});
  if(state==='failed') {
    const ended=await finish(home,{runId,summary:'all good'});
    assert.equal(ended.status,'failed');assert.match(ended.error,/verify/);assert.notEqual(ended.summary,'all good');
    assert.equal(step(ended,'verify').error,'tests failed');assert.equal((await get(home,runId)).status,'failed');
  }else{
    for(const status of [undefined,'succeeded','degraded'])await assert.rejects(finish(home,{runId,status}),/verify/);
    const saved=await get(home,runId);assert.equal(saved.version,before.version);assert.equal(saved.finishedAt,null);
    assert.equal(saved.status,before.status);assert.equal(step(saved,'verify').status,state);
    if(state==='blocked')assert.equal(step(saved,'verify').blockReason,'approval');
    await update(home,{runId,nodeId:'verify',status:'succeeded'});
    assert.equal((await finish(home,{runId})).status,'succeeded');
  }
});

test('finish checks the frozen required set and rejects a missing card',async t=>{
  const home=await fixture(t),{runId}=await start(home,opts);
  await assert.rejects(update(home,{runId,nodeId:'verify',status:'skipped',reason:'convenience'}),/verify/);
  await completeRemaining(home,runId);
  const path=join(home,'workflow-runs',runId+'.json');const saved=JSON.parse(await readFile(path,'utf8'));
  saved.steps=saved.steps.filter(s=>s.nodeId!=='verify');await writeFile(path,JSON.stringify(saved));
  await assert.rejects(finish(home,{runId}),/verify/);
  assert.equal((await finish(home,{runId,status:'cancelled'})).status,'cancelled');
});

test('finish respects config skips and refuses to hide open or failed dynamic work',async t=>{
  const home=await fixture(t),{runId}=await start(home,{...opts,workflow:{stepsEnabled:{build:false}}});
  await completeRemaining(home,runId);
  const disabled=step(await get(home,runId),'verify');assert.equal(disabled.status,'skipped');assert.ok(disabled.skipReason);
  await update(home,{runId,nodeId:'integration',dynamic:true,status:'running'});
  await assert.rejects(finish(home,{runId}),/integration/);
  await update(home,{runId,nodeId:'integration',status:'failed'});
  assert.equal((await finish(home,{runId,status:'degraded'})).status,'failed');
});

test('MCP default finish cannot swallow blocked verification',async t=>{
  const home=await fixture(t),{runId}=await start(home,opts);
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home}});
  const call=args=>rt.callTool('agent_orchestrate',{action:'workflow_run',scope:'chat',conversationId:'chat',runId,...args});
  await call({runAction:'step',nodeId:'verify',stepStatus:'blocked',reason:'approval'});
  await assert.rejects(call({runAction:'finish'}),/verify/);
  assert.equal((await call({runAction:'status'})).run.status,'blocked');
});

test('start snapshots configured topology, models, enabled delivery and start node',async t=>{
  const home=await fixture(t);
  const r=await start(home,{...opts,workflow:{activePreset:'triple_parallel',nodes:{backend:{overrideModel:'builder-model'}}},startNodeId:'spec',now:()=>100});
  assert.equal(r.version,1); assert.equal(r.degraded,false); assert.equal(r.activeNodeId,'spec');
  assert.equal(step(r,'spec').status,'running'); assert.equal(step(r,'spec').startedAt,100);
  for(const id of ['adv1Plan','adv2Plan','synth1','design','delivery:review'])assert.equal(step(r,id).status,'pending');
  for(const id of ['delivery:pr','delivery:release','delivery:prodCheck'])assert.equal(step(r,id).status,'skipped');
  assert.equal(step(r,'auditNode').status,'skipped'); assert.equal(step(r,'backend').configuredModel,'builder-model');
  const audit=await start(home,{...opts,conversationId:'audit',workflow:{activePreset:'supervised_full',stepsEnabled:{gate:false,build:false}},startNodeId:'gate'});
  assert.equal(audit.activeNodeId,null); assert.equal(step(audit,'auditNode').status,'pending');
  for(const id of ['adv2Plan','gate','backend','verify'])assert.equal(step(audit,id).status,'skipped');
  for(const args of [{goal:' '},{conversationId:''},{conversationId:'a'.repeat(257)},{workflow:{bogus:true}}])await assert.rejects(start(home,{...opts,...args}));
});

test('duplicate guard is atomic for competing starts; supersede cancels blocked predecessor',async t=>{
  const home=await fixture(t);
  const results=await Promise.allSettled([start(home,opts),start(home,opts)]);
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
  assert.match(results.find(x=>x.status==='rejected').reason.message,/active workflow run/i);
  const old=(await active(home,opts)).runId;
  await update(home,{runId:old,nodeId:'intake',status:'blocked'});
  await assert.rejects(start(home,opts),/active workflow run/i);
  const next=await start(home,{...opts,supersede:true});
  assert.equal((await active(home,opts)).runId,next.runId);const previous=await get(home,old);
  assert.equal(previous.status,'cancelled');assert.ok(previous.finishedAt);
  await assert.rejects(update(home,{runId:old,nodeId:'intake',status:'pending'}));
});

test('ask_question resumes on advancement without clearing gate or other approvals',async t=>{
  const home=await fixture(t),{runId}=await start(home,opts);
  const move=(nodeId,status,reason)=>update(home,{runId,nodeId,status,reason});
  await move('intake','blocked','approval');await move('gate','blocked','ask_question');
  let r=await move('backend','running');assert.equal(r.status,'blocked');assert.equal(r.activeNodeId,'intake');
  assert.equal(step(r,'gate').status,'blocked');
  await move('gate','succeeded');
  r=await move('intake','running');assert.equal(r.status,'running');assert.equal(step(r,'intake').blockReason,null);
  await move('backend','blocked','ask_question');r=await move('verify','succeeded');
  assert.equal(step(r,'backend').status,'running');assert.equal(r.status,'running');
});

test('主控关闭的步骤不接受重复主控更新或匹配的适配器回执',async t=>{
  const home=await fixture(t),{runId}=await start(home,opts),nodeId='backend';
  const move=(status,extra={})=>update(home,{runId,nodeId,status,...extra});
  await move('running',{source:'adapter',jobId:'job'});const guessed=await move('failed');
  for(const extra of [{},{source:'adapter',jobId:'other'},{source:'adapter',jobId:'job'}]){
    const ignored=await move('succeeded',extra);assert.equal(ignored.reason,'terminal_immutable');assert.equal(ignored.run.version,guessed.version);
  }
  assert.equal(step(await get(home,runId),nodeId).authoritativeSource,'master');
});

test('未验证的派活回执降级，主控可纠正但主控终态不可再改',async t=>{
  const home=await fixture(t),{runId}=await start(home,{...opts,workflow:dshBuilder,execution:background});
  const dsh={run:async(_scope,{jobId})=>({jobId,status:'answered',answer:'未完成',successVerified:false})};
  const rt=await createMcpRuntime({configDir:join(home,'config'),config:{stateHome:home,telemetryHome:home},adapters:{dsh}});
  const nodeId='backend';
  const receipt=await rt.callTool('agent_orchestrate',{action:'dispatch_agent',scope:'chat',agent:'dsh',prompt:'执行',runId,nodeId});
  let run=await get(home,runId),card=step(run,nodeId);
  assert.equal(card.status,'degraded');assert.equal(card.authoritativeSource,'adapter');
  assert.equal(card.summary,'未完成');assert.match(card.degradedReason,/未经验证/);assert.equal(run.degraded,true);
  run=await update(home,{runId,nodeId,status:'succeeded',summary:'已核验'});card=step(run,nodeId);
  assert.equal(card.status,'succeeded');assert.equal(card.authoritativeSource,'master');
  assert.equal(card.degradedReason,null);assert.equal(run.degraded,false);
  for(const source of ['master','adapter']){
    const ignored=await update(home,{runId,nodeId,status:'failed',source,jobId:receipt.jobId});
    assert.equal(ignored.reason,'terminal_immutable');assert.equal(ignored.run.version,run.version);
  }
  await completeRemaining(home,runId);
  assert.equal((await finish(home,{runId})).status,'succeeded');
});

test('dynamic cards, bounded history and redaction survive persistence; degradation wins at finish',async t=>{
  const home=await fixture(t),r=await start(home,{...opts,goal:'sk-private'}),runId=r.runId,nodeId='fix:1';
  const move=(status,extra={})=>update(home,{runId,nodeId,status,...extra});
  await assert.rejects(move('running'));await assert.rejects(move('bad',{dynamic:true}));await assert.rejects(move('running',{source:'bogus',dynamic:true}));
  await move('pending',{lane:'builder',title:'sk-private',parentNodeId:'backend'});
  for(let n=0;n<12;n++)await move('running',{event:`${n} sk-private`});
  const card=step(await move('degraded',{degradedReason:'sk-private',summary:'sk-private'}),nodeId);
  assert.equal(card.dynamic,true);assert.equal(card.parentNodeId,'backend');assert.equal(card.events.length,10);assert.match(card.events[0].text,/^2 /);
  await completeRemaining(home,runId);
  await assert.rejects(finish(home,{runId,status:'pending'}));assert.equal((await finish(home,{runId,summary:'sk-private'})).status,'degraded');
  assert.doesNotMatch(await readFile(join(home,'workflow-runs',runId+'.json'),'utf8'),/sk-private/);
  assert.equal(await active(home,opts),null);
});

test('lock-free reads derive stale without writing; active jobs and version-only polling',async t=>{
  const home=await fixture(t),dir=join(home,'workflow-runs');assert.deepEqual(await poll(home,opts),{changed:false,activeRunId:null,version:0,run:null});
  const {runId}=await start(home,{...opts,now:()=>0});await update(home,{runId,nodeId:'intake',jobId:'live',status:'running',now:()=>1});
  const file=join(dir,runId+'.json'),index=join(dir,'index.json'),disk=await readFile(file,'utf8'),idx=await readFile(index,'utf8');
  // Unrecognizable, held write locks would cause any writer to fail immediately.
  for(const name of ['index',runId]){const path=join(dir,name+'.lock');await mkdir(path);await writeFile(join(path,'held'),'locked');}
  const opts2={conversationId:'chat',sinceRunId:runId,sinceVersion:2,now:()=>300002};
  const stale=await poll(home,opts2);assert.equal(stale.changed,true);assert.equal(stale.run.derivedStatus,'stale');assert.equal(step(stale.run,'intake').stale,true);
  for(const activeJobIds of [['live'],new Set(['live'])])assert.deepEqual(await poll(home,{...opts2,activeJobIds}),{changed:false,activeRunId:runId,version:2});
  assert.equal((await get(home,runId,{now:()=>300001})).stale,false);assert.equal((await list(home,opts2))[0].stale,true);
  assert.equal(await readFile(file,'utf8'),disk);assert.equal(await readFile(index,'utf8'),idx);
});

test('history keeps newest 20 finished, never prunes active runs, and polls latest finished conversation run',async t=>{
  const home=await fixture(t);const activeRun=await start(home,{...opts,conversationId:'pinned',now:()=>0});let first,last;
  for(let i=1;i<=21;i++){const r=await start(home,{...opts,conversationId:String(i),now:()=>i});await finish(home,{runId:r.runId,status:i===21?'failed':'cancelled',now:()=>i});first??=r;last=r;}
  assert.equal((await get(home,activeRun.runId)).status,'running');
  assert.equal(await get(home,first.runId),null);
  assert.deepEqual((await list(home,{limit:2})).map(r=>r.conversationId),['21','20']);
  assert.equal((await poll(home,{conversationId:'21'})).run.status,'failed');
  assert.equal((await poll(home,{})).run.conversationId,'pinned');await assert.rejects(get(home,'../index'));
});

test('跨项目超过全局上限时删除最旧的已结束运行及文件，不裁剪活跃运行',async t=>{
  const home=await fixture(t),dir=join(home,'workflow-runs');
  await mkdir(dir);
  const rows=Array.from({length:200},(_,i)=>({runId:'run-'+i,projectKey:'project-'+i,status:i===0?'running':'succeeded',updatedAt:i,startedAt:i}));
  await writeFile(join(dir,'index.json'),JSON.stringify(rows));
  for(const row of rows.slice(0,3))await writeFile(join(dir,row.runId+'.json'),JSON.stringify(row));
  const next=await start(home,{...opts,now:()=>201});
  const index=JSON.parse(await readFile(join(dir,'index.json'),'utf8'));
  assert.equal(index.length,200);assert(index.some(r=>r.runId===next.runId));
  assert((await readdir(dir)).includes('run-0.json'));assert(!(await readdir(dir)).includes('run-1.json'));
  assert((await readdir(dir)).includes('run-2.json'));
  for(const row of index)row.status='running';
  await writeFile(join(dir,'index.json'),JSON.stringify(index));
  await assert.rejects(start(home,{...opts,conversationId:'overflow'}),/全局上限/);
});

test('MCP start, poll, step, worker calibration, finish and latest status share state with both consoles',async t=>{
  const home=await fixture(t);
  await writeFile(join(home,'pipeline.json'),JSON.stringify({workflow:{nodes:{intake:{title:'From pipeline'}}}}));
  const rows=new Map();let runId;
  const claude={jobs:{rows},async run(scope,{jobId}){
    // The dispatch must be visible before the adapter returns its receipt.
    const card=step(await get(home,runId),'backend');assert.equal(card.jobId,jobId);assert.equal(card.actualAgent,'claude');
    rows.set(jobId,{jobId,status:'running'});return {jobId,status:'running'};
  },async status(scope,jobId){rows.delete(jobId);return {jobId,status:'answered',answer:'done sk-private',observedModel:'actual'};}};
  const codex={async run(){return {jobId:'sync',status:'noResult',error:'empty'};},async status(){return {jobId:'later',status:'cancelled',error:'stopped'};}};
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home},configDir:home,adapters:{claude,codex}});
  const call=(action,args={})=>rt.callTool('agent_orchestrate',{action,scope:'chat',...args});
  const wr=(runAction,args={})=>call('workflow_run',{conversationId:'chat',runAction,...args});
  const draft={goal:'approved',visibility:'background',workflow:{nodes:{intake:{title:'From pipeline'}},
    lanes:{master:{agent:'codex',model:'auto'},builder:{agent:'claude',model:'auto'}}}};
  const {preview}=await wr('preview',draft);
  const started=(await wr('start',{...draft,confirmation:'confirmed',previewId:preview.id})).run;
  runId=started.runId;
  assert.equal(step(started,'intake').title,'From pipeline');
  const {jobId}=await call('dispatch_agent',{agent:'claude',prompt:'test',runId,nodeId:'backend'});
  const version=(await wr('status',{runId})).run.version;
  assert.deepEqual(await call('workflow_run_poll',{runId,sinceVersion:version}),{changed:false,activeRunId:runId,version});
  // Cross-conversation isolation
  assert.equal((await rt.callTool('agent_orchestrate',{action:'workflow_run_poll',scope:'other',runId})).run,null);
  await assert.rejects(rt.callTool('agent_orchestrate',{action:'workflow_run',scope:'other',runAction:'step',runId,nodeId:'backend',stepStatus:'failed'}),/does not belong/);
  await call('agent_status',{agent:'claude',jobId});
  const card=step((await wr('status',{runId})).run,'backend');assert.equal(card.status,'degraded');assert.equal(card.authoritativeSource,'adapter');
  assert.equal(card.observedModel,'actual');assert.equal(card.summary,'done [REDACTED]');
  await rt.callTool('codex_worker_run',{scope:'chat',prompt:'test',runId,nodeId:'spec'});
  assert.equal(step((await wr('status',{runId})).run,'spec').error,'empty');
  codex.run=async()=>({jobId:'later',status:'running'});await rt.callTool('codex_worker_run',{scope:'chat',prompt:'test',runId,nodeId:'verify'});
  await rt.callTool('codex_worker_status',{scope:'chat',jobId:'later'});
  assert.equal(step((await wr('status',{runId})).run,'verify').status,'failed');
  await wr('finish',{runId,status:'cancelled'});assert.equal((await wr('list')).runs[0].status,'cancelled');
  for(const op of [a=>rt.callTool('app_console_action',a),({action,...a})=>consoleOperations(rt).get(action)(a)]){
    assert.equal((await op({action:'workflow_run_get',runId})).run.runId,runId);
    assert.equal((await op({action:'workflow_run_list',conversationId:'chat',limit:1})).runs.length,1);
    assert.equal((await op({action:'workflow_run_poll',conversationId:'chat'})).run.status,'cancelled');
    await assert.rejects(async()=>op({action:'workflow_run_get',runId,status:'running'}));
  }
});

test('MCP and app polling suppress stale for live jobs from all four adapters, not terminal rows',async t=>{
  const home=await fixture(t),{runId}=await start(home,{...opts,now:()=>0});
  const adapters=Object.fromEntries(['codex','claude','dsh','agy'].map(a=>[a,{jobs:{rows:new Map()}}]));
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home},adapters});
  const {version}=await update(home,{runId,nodeId:'intake',status:'running',jobId:'live',now:()=>1});
  for(const adapter of Object.values(adapters)){
    const row={jobId:'live',status:'running'};adapter.jobs.rows.set('live',row);
    assert.equal((await rt.callTool('agent_orchestrate',{action:'workflow_run_poll',scope:'chat',runId,sinceVersion:version})).changed,false);
    assert.equal((await rt.callTool('app_console_action',{action:'workflow_run_poll',runId,sinceVersion:version})).changed,false);
    row.status='answered';assert.equal((await rt.callTool('agent_orchestrate',{action:'workflow_run_poll',scope:'chat',runId})).run.stale,true);
  }
});

test('hook emits reminder alone, with advice, never for shortcut replies or an unrelated chat',async t=>{
  const home=await fixture(t);await writeFile(join(home,'config.json'),JSON.stringify({stateHome:home}));
  await writeFile(join(home,'connectivity.json'),JSON.stringify({agents:{claude:{ok:true,checkedAt:Date.now()}}}));
  const invoke=(lastUserInput,conversationId='chat')=>{
    const proc=spawnSync(process.execPath,['scripts/collab-hook.mjs'],{input:JSON.stringify({conversationId,lastUserInput,cwd:home}),encoding:'utf8',windowsHide:true,env:configDirEnv(home)});
    assert.equal(proc.status,0);return JSON.parse(proc.stdout);
  };
  assert.deepEqual(invoke('hi'),{});const r=await start(home,opts);assert.deepEqual(invoke('hi','different'),{});
  const [only]=invoke('hi').injectSteps;assert.deepEqual(Object.keys(only.systemMessage),['systemMessage']);
  assert.match(only.systemMessage.systemMessage,new RegExp(r.runId.slice(0,8)));assert.match(only.systemMessage.systemMessage,/intake.*workflow_run/);
  const [both]=invoke('设计跨模块架构').injectSteps;assert.deepEqual(Object.keys(both.systemMessage),['systemMessage']);
  assert.match(both.systemMessage.systemMessage,/进度打点提醒/);assert.match(both.systemMessage.systemMessage,/w2/);
  assert.deepEqual(invoke('w1'),{});await finish(home,{runId:r.runId,status:'cancelled'});assert.deepEqual(invoke('hi'),{});
});

test('concurrent step writers retain every version; dynamic ids and total card count are bounded',async t=>{
  const home=await fixture(t),r=await start(home,opts),runId=r.runId;
  const add=nodeId=>update(home,{runId,nodeId,dynamic:true,status:'pending'});
  for(const id of ['','../escape','x'.repeat(81)])await assert.rejects(add(id));
  await Promise.all(['one','two','three','four'].map(add));
  let stored=await get(home,runId);assert.equal(stored.version,5);
  for(let n=stored.steps.length;n<60;n++)stored=await add(`dynamic-${n}`);
  assert.equal(stored.steps.length,60);await assert.rejects(add('overflow'),/limit/);
  assert.equal((await get(home,runId)).version,stored.version);
});

test('已核验的适配器回执可成功，不虚构模型证据',async t=>{
  const home=await fixture(t),{runId}=await start(home,{...opts,workflow:dshBuilder,execution:background}),nodeId='backend';
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home},adapters:{dsh:{run:async(s,{jobId})=>({jobId,status:'running'}),status:async()=>({status:'answered',answer:'OK',successVerified:true})}}});
  const {jobId}=await rt.callTool('agent_orchestrate',{action:'dispatch_agent',scope:'chat',agent:'dsh',prompt:'run',model:'requested',runId,nodeId});
  await rt.callTool('agent_orchestrate',{action:'agent_status',scope:'chat',agent:'dsh',jobId});
  const card=step(await get(home,runId),nodeId);assert.equal(card.status,'succeeded');assert.equal(card.error,null);assert.equal(card.observedModel,null);
});

test('finished workflow cannot conceal a late worker receipt or increment its version',async t=>{
  const home=await fixture(t),{runId}=await start(home,{...opts,execution:background}),nodeId='backend';
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home},adapters:{codex:{run:async(s,{jobId})=>({jobId,status:'running'}),status:async()=>({status:'unknownSubmission',error:'disconnected'})}}});
  const {jobId}=await rt.callTool('codex_worker_run',{scope:'chat',prompt:'work',runId,nodeId});
  const done=await finish(home,{runId,status:'cancelled'});
  const receipt=await rt.callTool('codex_worker_status',{scope:'chat',jobId});assert.equal(receipt.status,'unknownSubmission');
  assert.equal((await get(home,runId)).version,done.version);
});

test('Sol R1 regressions: adapter cannot unblock ask_question, exclusive jobId, v1 supersede poll, and crash-window recovery',async t=>{
  const home=await fixture(t),r1=await start(home,opts);
  await update(home,{runId:r1.runId,nodeId:'gate',status:'blocked',reason:'ask_question'});
  // Adapter terminal update must NOT clear ask_question / approve gate
  const afterAdapter=await update(home,{runId:r1.runId,nodeId:'backend',source:'adapter',jobId:'j1',status:'running'});
  assert.equal(step(afterAdapter,'gate').status,'blocked');
  // Exclusive jobId prevents double-binding running step and late receipt mismatch
  await assert.rejects(update(home,{runId:r1.runId,nodeId:'backend',source:'adapter',jobId:'j2',status:'running'}),/active bound job/);
  const mismatch=await update(home,{runId:r1.runId,nodeId:'backend',source:'adapter',jobId:'j2',status:'succeeded'});
  assert.equal(mismatch.ignored,true);assert.equal(mismatch.reason,'job_mismatch');
  // Superseding v1 with a new v1 returns changed:true when polling by conversationId + sinceRunId
  const r2=await start(home,{...opts,supersede:true});
  const polled=await poll(home,{conversationId:'chat',sinceRunId:r1.runId,sinceVersion:1});
  assert.equal(polled.changed,true);assert.equal(polled.activeRunId,r2.runId);
  // Crash window: run file finished on disk while index still says running
  const runFile=join(home,'workflow-runs',r2.runId+'.json');
  const disk=JSON.parse(await readFile(runFile,'utf8'));disk.status='succeeded';disk.finishedAt=Date.now();
  await writeFile(runFile,JSON.stringify(disk));
  const r3=await start(home,opts);
  assert.equal(r3.status,'running');assert.notEqual(r3.runId,r2.runId);
  // Step-level stale triggers changed:true even if another step has a live job
  await update(home,{runId:r3.runId,nodeId:'spec',status:'running',now:()=>10});
  await update(home,{runId:r3.runId,nodeId:'backend',status:'running',jobId:'alive',now:()=>20});
  const stepStale=await poll(home,{conversationId:'chat',runId:r3.runId,sinceVersion:3,activeJobIds:['alive'],now:()=>1000000});
  assert.equal(stepStale.changed,true);assert.equal(stepStale.run.stale,false);assert.equal(step(stepStale.run,'spec').stale,true);
  // finish() settles running/blocked steps so none remain stuck
  const ended=await finish(home,{runId:r3.runId,status:'cancelled'});
  assert.equal(step(ended,'spec').status,'failed');assert.equal(step(ended,'backend').status,'failed');
});

test('Sol R2 regressions: codex_worker_run accepts conversationId and agent_cancel syncs bound step',async t=>{
  const home=await fixture(t);
  const codex={run:async(s,{jobId})=>({jobId,status:'running'}),cancel:async()=>({requested:true})};
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home},adapters:{codex}});
  const draft={action:'workflow_run',conversationId:'real-conv',goal:'test',visibility:'background'};
  const {preview}=await rt.callTool('agent_orchestrate',{...draft,runAction:'preview'});
  const {run}=await rt.callTool('agent_orchestrate',{...draft,runAction:'start',confirmation:'confirmed',previewId:preview.id});
  const {jobId}=await rt.callTool('codex_worker_run',{conversationId:'real-conv',runId:run.runId,nodeId:'backend',prompt:'do work'});
  await rt.callTool('codex_worker_control',{action:'cancel',jobId});
  const after=await get(home,run.runId);
  assert.equal(step(after,'backend').status,'failed');assert.match(step(after,'backend').error,/取消/);
});

test('redacted conversation labels do not merge distinct conversations in the index or hook lookup',async t=>{
  const home=await fixture(t),a='sk-private-alpha',b='sk-private-beta';
  const first=await start(home,{...opts,conversationId:a});const second=await start(home,{...opts,conversationId:b});
  assert.equal(first.conversationId,'[REDACTED]');assert.equal((await active(home,{conversationId:a})).runId,first.runId);
  assert.equal((await active(home,{conversationId:b})).runId,second.runId);assert.doesNotMatch(await readFile(join(home,'workflow-runs','index.json'),'utf8'),/sk-private/);
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home}});
  assert.equal((await rt.callTool('app_console_action',{action:'workflow_run_poll',conversationId:a})).run.runId,first.runId);
});

test('host-run steps get a longer lease and an idle running run is not reported lost',async t=>{
  const home=await fixture(t),{runId}=await start(home,{...opts,now:()=>0});
  await update(home,{runId,nodeId:'intake',status:'running',now:()=>1});
  // A host step without a job survives the 5-minute job lease (e.g. a 10-minute review wait)...
  let r=await get(home,runId,{now:()=>14*60*1000});assert.equal(r.stale,false);assert.equal(step(r,'intake').stale,false);
  // ...but is reported once the host lease runs out.
  r=await get(home,runId,{now:()=>15*60*1000+2});assert.equal(r.stale,true);assert.equal(r.derivedStatus,'stale');assert.equal(step(r,'intake').stale,true);
  // All steps settled while the long-running goal waits for the user: idle, not lost.
  await update(home,{runId,nodeId:'intake',status:'succeeded',now:()=>2});
  r=await get(home,runId,{now:()=>24*60*60*1000});assert.equal(r.status,'running');assert.equal(r.stale,false);assert.equal(r.derivedStatus,'running');
  const p=await poll(home,{conversationId:'chat',runId,now:()=>24*60*60*1000});assert.equal(p.run.stale,false);
});

test('主控重开适配器终态时解绑旧任务，允许同一步重新派发',async t=>{
  const home=await fixture(t),{runId}=await start(home,{...opts,workflow:dshBuilder,execution:background}),nodeId='backend';
  const dsh={run:async(_scope,{jobId})=>({jobId,status:'answered',answer:'未完成',successVerified:false})};
  const rt=await createMcpRuntime({configDir:join(home,'config'),config:{stateHome:home,telemetryHome:home},adapters:{dsh}});
  const dispatch=()=>rt.callTool('agent_orchestrate',{action:'dispatch_agent',scope:'chat',agent:'dsh',prompt:'执行',runId,nodeId});
  const first=await dispatch();
  const terminal=step(await get(home,runId),nodeId);
  assert.equal(terminal.status,'degraded');
  assert.equal(terminal.jobId,first.jobId);
  const reopened=step(await update(home,{runId,nodeId,status:'running'}),nodeId);
  assert.equal(reopened.jobId,null);
  const second=await dispatch();
  assert.notEqual(second.jobId,first.jobId);
  assert.equal(step(await get(home,runId),nodeId).jobId,second.jobId);
});

test('主控重开步骤时若传入新 jobId 则保留新关联',async t=>{
  const home=await fixture(t),{runId}=await start(home,{...opts,workflow:dshBuilder,execution:background}),nodeId='backend';
  const dsh={run:async(_scope,{jobId})=>({jobId,status:'answered',answer:'未完成',successVerified:false})};
  const rt=await createMcpRuntime({configDir:join(home,'config'),config:{stateHome:home,telemetryHome:home},adapters:{dsh}});
  await rt.callTool('agent_orchestrate',{action:'dispatch_agent',scope:'chat',agent:'dsh',prompt:'执行',runId,nodeId});
  const reopened=step(await update(home,{runId,nodeId,status:'running',jobId:'新任务'}),nodeId);
  assert.equal(reopened.jobId,'新任务');
});


test('only a verified delivery of the same pipeline can supersede its failed attempts',async t=>{
  const home=await fixture(t);
  for(const [pipelineId,deliveryVerified,suffix,expected] of [
    ['p',true,'delivery','succeeded'],['q',true,'delivery','failed'],
    ['p',false,'delivery','failed'],['p',true,'2','failed']]){
    const {runId}=await start(home,opts);
    await completeRemaining(home,runId);
    await update(home,{runId,nodeId:'p:1',parentNodeId:'backend',dynamic:true,pipelineId:'p',status:'failed'});
    await update(home,{runId,nodeId:pipelineId+':'+suffix,parentNodeId:'backend',dynamic:true,pipelineId,deliveryVerified,status:'succeeded'});
    const result=await finish(home,{runId});
    assert.equal(result.status,expected);assert.equal(step(result,'p:1').status,'failed');
  }
});

test('legacy active runs distinguish disabled nodes from manual skips',async t=>{
  const home=await fixture(t);
  for(const manual of [true,false]){
    const {runId}=await start(home,opts);await completeRemaining(home,runId);
    const path=join(home,'workflow-runs',runId+'.json');const saved=JSON.parse(await readFile(path,'utf8'));
    delete saved.requiredNodeIds;for(const s of saved.steps)delete s.skipReason;
    if(manual)step(saved,'verify').status='skipped';
    await writeFile(path,JSON.stringify(saved));
    if(manual){await assert.rejects(finish(home,{runId}),/verify/);await finish(home,{runId,status:'cancelled'});}
    else assert.equal((await finish(home,{runId})).status,'succeeded');
  }
});

test('finish during rework preserves running and blocked attempts with older failures',async t=>{
  const home=await fixture(t),{runId}=await start(home,opts);await completeRemaining(home,runId);
  const opt={runId,dynamic:true,pipelineId:'p',parentNodeId:'backend'};
  await update(home,{...opt,nodeId:'p:1',status:'failed'});
  for(const status of ['running','blocked']){
    const saved=await update(home,{...opt,nodeId:'p:delivery',status});
    await assert.rejects(finish(home,{runId}),/p:delivery/);
    assert.equal((await get(home,runId)).version,saved.version);
  }
  await assert.rejects(update(home,{runId,nodeId:'p:delivery',status:'succeeded'}),/所属流水线/);
  await update(home,{...opt,nodeId:'p:delivery',status:'succeeded',deliveryVerified:true});
  assert.equal((await finish(home,{runId})).status,'succeeded');
});

test('verified takeover preserves unrelated blockers and ignores late writes to the old delivery',async t=>{
  const home=await fixture(t),{runId}=await start(home,opts);
  await completeRemaining(home,runId);
  const delivery=(pipelineId,parentNodeId,status,extra={})=>update(home,{runId,pipelineId,parentNodeId,
    nodeId:pipelineId+':delivery',dynamic:true,status,...extra});
  await delivery('A','backend','blocked');
  await delivery('unrelated','frontend','blocked');
  await delivery('B','backend','succeeded',{deliveryVerified:true,replacedPipelines:['A','unrelated']});
  const run=await get(home,runId);
  assert.deepEqual(step(run,'B:delivery').replacedPipelines,['A']);
  assert.equal(step(run,'A:delivery').supersededBy,'B:delivery');
  assert.equal(step(run,'unrelated:delivery').status,'blocked');
  assert.equal((await delivery('A','backend','running')).ignored,true);
  await assert.rejects(finish(home,{runId}),/unrelated:delivery=blocked/);
});

test('console notices survive restart, separate projects and ignore unchanged polls',async t=>{
  const home=await fixture(t);
  const config={configDir:join(home,'config'),config:{stateHome:home,telemetryHome:home}};
  const rt=await createMcpRuntime(config);
  const {runId}=await start(home,opts);
  const list=()=>rt.callTool('app_console_action',{action:'workflow_notices'});
  assert.equal((await list()).unread,0);
  await update(home,{runId,nodeId:'backend',status:'blocked',reason:'budget'});
  const initial=await list();assert.equal(initial.unread,1);
  const warning=initial.items.find(x=>x.kind==='budget');assert.equal(warning.runId,runId);
  await poll(home,{runId});assert.deepEqual(await list(),initial);
  await rt.callTool('app_console_action',{action:'workflow_notice_update',muted:true,readIds:[warning.id]});
  const restarted=consoleOperations(await createMcpRuntime(config));
  const next=await restarted.get('workflow_notices')({});assert.equal(next.muted,true);assert.equal(next.unread,0);
  const other=await restarted.get('workflow_notices')({repoPath:home});assert.equal(other.items.length,0);
  await finish(home,{runId,status:'cancelled'});
  assert.equal((await list()).items[0].kind,'completed');assert.equal((await list()).unread,1);
  await assert.rejects(restarted.get('workflow_notice_update')({muted:'false'}),/静音/);
});
