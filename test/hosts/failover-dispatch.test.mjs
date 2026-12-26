import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {planAlternatives} from '../../hosts/failover-dispatch.mjs';
import {withPools} from '../../hosts/subscriptions.mjs';

const primary={agent:'codex',model:'gpt-6.2-astra',effort:''};
const cash={agent:'codex',model:'gpt-6.2-sol',effort:'',costGuard:'auto'};
const sub={agent:'claude',model:'claude-opus-5-5',effort:'',costGuard:'ask'};
async function setup(t,fail=()=>({status:'failed',error:'HTTP 429'}),alternate){
  const home=await mkdtemp(join(tmpdir(),'warp-switch-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10}));
  const calls=[],receipts=[];
  const adapter=agent=>({status:async()=>receipts.shift(),cancel:async()=>({requested:true}),run:async(scope,options)=>{
    calls.push([agent,options.model]);assert.equal(options.budget,undefined);
    if(options.model===primary.model)return fail(options);
    return alternate??{status:'answered',observedModel:options.model,answer:'ok'};
  }});
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home},
    adapters:{codex:adapter('codex'),claude:adapter('claude')}});
  const call=(action,args={})=>rt.callTool('agent_orchestrate',{action,...args});
  await call('update_workflow',{trustLevel:'L3',workflow:{failover:{enabled:true,unattended:'host'},
    lanes:{advisor1:{...primary,fallbacks:[cash,sub]}}}});
  const app=(action,args)=>rt.callTool('app_console_action',{action,acknowledged:true,...args});
  const {id}=await app('subscription_save',{pool:{provider:'vendor',account:'test',plan:'pro',scope:'local',channels:['claude'],ttlMs:600000}});
  await app('subscription_update',{id,snapshot:{capturedAt:Date.now(),windows:['5h','7d'].map(name=>({name,unit:'%',value:80,direction:'used',limit:100}))}});
  rt.config.subscriptionRoutes={claude:{subscriptionOnly:true,poolId:id}};
  const offer={agent:sub.agent,model:sub.model,poolId:id,requestId:'new-sub-request',units:{'5h':10,'7d':5}};
  const run=(policy,extra={})=>call('dispatch_agent',{agent:'codex',lane:'advisor1',readOnly:true,prompt:'test',failoverPolicy:policy,...extra});
  const approve=r=>call('failover_decide',{approvalId:r.failover.approvalId,candidate:sub,decision:'approve'});
  return {rt,calls,receipts,run,call,approve,home,offer,id,view:()=>withPools(home,p=>p.list()[0])};
}

test('a verified subscription outranks cash only after all gates; approval is still mandatory',async t=>{
  const {calls,run,approve,offer,view}=await setup(t);
  const policy={subscriptions:[offer]};const before=view();
  const first=await run(policy);assert.equal(first.failover.mode,'ask');assert.equal(first.failover.candidate.agent,sub.agent);
  assert.deepEqual(view(),before);assert.equal(calls.length,1);
  await approve(first);const r=await run(policy);
  assert.equal(r.failover.mode,'approved');assert.equal(r.selection.requested,primary.model);
  assert.equal(r.selection.observed,sub.model);assert.deepEqual(calls,[[primary.agent,primary.model],[sub.agent,sub.model]]);
  assert.equal(view().holds.length,1);assert.equal(view().holds[0].requestId,offer.requestId);
});

test('pool changes between approval and dispatch cannot send either the old task or a paid substitute',async t=>{
  const {run,calls,approve,home,offer,id}=await setup(t);
  const policy={subscriptions:[offer]};await approve(await run(policy));
  withPools(home,p=>p.failed(id));const r=await run(policy);
  assert.equal(r.failover.mode,'block');assert.equal(calls.length,1);
  assert.equal(r.selection.rejected[0].reason,'query_failed');
});

test('locked model disables host takeover, cross-agent approvals and automatic fallback',async t=>{
  const {calls,run,offer,call}=await setup(t);
  const r=await run({subscriptions:[offer],lockModel:true});
  assert.equal(r.failover.switched,false);assert.equal(calls.length,1);
  assert.deepEqual(r.selection.rejected.map(x=>x.reason),['model_locked','model_locked']);
  assert.deepEqual((await call('failover_status')).pendingDecisions,[]);
  await assert.rejects(run({lockModel:'false'}),/无效/);
  await assert.rejects(run({subscriptions:[offer,offer]}),/无效/);
});

test('insufficient or missing windows cannot become cash fallback for an explicitly budgeted request',async t=>{
  for(const [units,reason] of [[{'5h':1},'invalid_units'],[{'5h':1,'7d':21},'insufficient_quota']]){
    const {calls,run,offer,view}=await setup(t);
    const r=await run({subscriptions:[{...offer,units}]},{budget:{requestId:'main',bound:0.5}});
    assert.deepEqual(r.selection.rejected.map(x=>x.reason),['no_separate_budget',reason]);
    assert.equal(calls.length,1);assert.equal(view().holds.length,0);assert.equal(r.failover.switched,false);
  }
});

test('permissions, quality and reviewer independence are checked before looking up the pool',()=>{
  const config={subscriptionRoutes:{claude:{subscriptionOnly:true,poolId:'none'}}};
  const check=(overrides={})=>planAlternatives({config,primary,candidates:[sub,cash],placementAllowed:()=>true,...overrides});
  assert.deepEqual(check({policy:{minimumRank:3,allowedAgents:['codex']}}).rejected.map(x=>x.reason),['agent_not_allowed','quality_floor']);
  assert.equal(check({reviewBuilder:sub}).rejected[0].reason,'review_collision');
  assert.equal(check({placementAllowed:()=>false}).fallbacks.length,0);
});

test('a submitted worker is never relaunched after a transport timeout',async t=>{
  const failure=()=>Object.assign(Error('timed out'),{code:'ETIMEDOUT'});
  const {calls,run,offer}=await setup(t,()=>{throw failure()});
  const r=await run({subscriptions:[offer]});assert.equal(r.failover.mode,'block');assert.equal(calls.length,1);
});

test('a late successful receipt can supersede an uncertain poll without another dispatch',async t=>{
  const {calls,run,call,receipts}=await setup(t,()=>({status:'running',jobId:'slow'}));
  const poll=()=>call('agent_status',{agent:'codex',jobId:'slow'});
  await run({});receipts.push({status:'failed',workerStopped:true,error:'HTTP 504'},
    {status:'failed',error:'HTTP 503'},{status:'answered',observedModel:primary.model});
  assert.equal((await poll()).failover.mode,'block');assert.equal((await poll()).failover.mode,'block');
  const done=await poll();assert.equal(done.status,'answered');assert.equal(done.selection.observed,primary.model);
  assert.equal(calls.length,1);assert.deepEqual((await call('failover_status')).pendingDecisions,[]);
});

test('manual cancellation prevents fallback approval even when a late poll looks like a provider fault',async t=>{
  const {run,call,receipts}=await setup(t,()=>({status:'running',jobId:'cancelled'}));
  const args={agent:'codex',jobId:'cancelled'};
  await run({});await call('agent_cancel',args);receipts.push({status:'failed',error:'HTTP 503'});
  assert.equal((await call('agent_status',args)).failover.mode,'block');
  assert.deepEqual((await call('failover_status')).pendingDecisions,[]);
});

test('a locked model mismatch is reported on immediate and asynchronous responses',async t=>{
  const mismatch={status:'answered',observedModel:cash.model};
  for(const asyncResult of [false,true]){
    const {run,call,calls,receipts}=await setup(t,()=>asyncResult?{status:'running',jobId:'mismatch'}:mismatch);
    let result=await run({lockModel:true});
    if(asyncResult){receipts.push(mismatch);result=await call('agent_status',{agent:'codex',jobId:'mismatch'})}
    assert.equal(result.status,'failed');assert.equal(result.selection.observed,cash.model);assert.equal(calls.length,1);
  }
});

test('quota taken by another worker after planning is checked under the actual reservation lock',async t=>{
  const {home,offer,id}=await setup(t);
  const config={subscriptionRoutes:{claude:{subscriptionOnly:true,poolId:id}}};
  const plan=planAlternatives({home,config,primary,policy:{subscriptions:[offer]},candidates:[sub],placementAllowed:()=>true});
  const booking=plan.booking(sub);assert.ok(booking);
  withPools(home,p=>{
    assert.equal(p.reserve({id,channel:'claude',requestId:'other-worker',units:{'5h':16,'7d':1}}).ok,true);
    const final=p.reserve({id,channel:'claude',requestId:booking.requestId,units:booking.units});
    assert.equal(final.reason,'insufficient_quota');assert.equal(p.list()[0].holds.length,1);
  });
});

test('the Codex control entry also fences a cancelled worker from later failover',async t=>{
  const {run,call,receipts,rt}=await setup(t,()=>({status:'running',jobId:'stop'}));
  await run({});await rt.callTool('codex_worker_control',{action:'cancel',jobId:'stop'});
  receipts.push({status:'failed',error:'HTTP 503'});
  assert.equal((await call('agent_status',{agent:'codex',jobId:'stop'})).status,'cancelled');
  assert.deepEqual((await call('failover_status')).pendingDecisions,[]);
});

test('a verified answer for the wrong locked model cannot mark a workflow node successful',async t=>{
  for(const delayed of [false,true]){
    const answer={status:'answered',observedModel:cash.model,successVerified:true};
    const {call,receipts,rt}=await setup(t,()=>delayed?{status:'running',jobId:'wrong'}:answer);
    const conversationId='workflow',settings={conversationId,visibility:'background',trustLevel:'L3',goal:'test',
      workflow:{activePreset:'triple_parallel',lanes:{advisor1:primary}}};
    const {preview}=await call('workflow_run',{...settings,runAction:'preview'});
    const {run}=await call('workflow_run',{...settings,runAction:'start',previewId:preview.id,confirmation:'confirmed'});
    const args={conversationId,runId:run.runId,nodeId:'adv1Plan',lane:'advisor1',agent:'codex',model:primary.model,
      readOnly:true,prompt:'test',failoverPolicy:{lockModel:true}};
    let res=await call('dispatch_agent',args);
    if(delayed){receipts.push(answer);res=await rt.callTool('codex_worker_status',{jobId:'wrong'})}
    assert.equal(res.status,'failed');assert.equal(res.successVerified,false);
    const {run:after}=await call('workflow_run',{runAction:'status',conversationId,runId:run.runId});
    assert.equal(after.steps.find(s=>s.nodeId===args.nodeId).status,'failed');
  }
});

test('uncertain polls block a workflow without abandoning the binding, then accept the original late result',async t=>{
  const {call,receipts,calls}=await setup(t,()=>({status:'running',jobId:'late'}));
  const conversationId='pending',settings={conversationId,visibility:'background',trustLevel:'L3',goal:'test',
    workflow:{activePreset:'triple_parallel',lanes:{advisor1:primary}}};
  const {preview}=await call('workflow_run',{...settings,runAction:'preview'});
  const {run}=await call('workflow_run',{...settings,runAction:'start',previewId:preview.id,confirmation:'confirmed'});
  const binding={conversationId,runId:run.runId};
  const node=async()=>(await call('workflow_run',{...binding,runAction:'status'})).run.steps.find(s=>s.nodeId==='adv1Plan');
  await call('dispatch_agent',{...binding,nodeId:'adv1Plan',lane:'advisor1',agent:'codex',model:primary.model,
    readOnly:true,prompt:'test',failoverPolicy:{lockModel:true}});
  receipts.push({status:'unknownSubmission'},{status:'failed',error:'HTTP 503'},
    {status:'answered',observedModel:primary.model,successVerified:true});
  const poll=()=>call('agent_status',{agent:'codex',jobId:'late'});
  await poll();assert.equal((await node()).status,'blocked');assert.equal((await node()).blockReason,'unknown_submission');
  await poll();assert.equal((await node()).status,'blocked');
  await poll();assert.equal((await node()).status,'succeeded');assert.equal(calls.length,1);
});

test('late subscription success marks the original hold finished, retaining it until a new snapshot',async t=>{
  const {run,call,offer,approve,view,receipts}=await setup(t,undefined,{status:'running',jobId:'late-sub'});
  const policy={subscriptions:[offer]};await approve(await run(policy));
  assert.equal((await run(policy)).status,'running');
  const poll=()=>call('agent_status',{agent:sub.agent,jobId:'late-sub'});
  receipts.push({status:'unknownSubmission'},{status:'failed',error:'HTTP 503'},
    {status:'answered',observedModel:sub.model,successVerified:true});
  await poll();await poll();assert.equal(view().holds[0].finishedAt,null);
  assert.equal((await poll()).status,'answered');
  assert.ok(view().holds[0].finishedAt>0);assert.equal(view().holds.length,1);
});

test('a late cancellation cannot overwrite a verified completed receipt',async t=>{
  const {call,run,receipts}=await setup(t,()=>({status:'running',jobId:'finished'}));
  const args={agent:'codex',jobId:'finished'};await run({});
  const done={status:'answered',successVerified:true,observedModel:primary.model};receipts.push(done,done);
  assert.equal((await call('agent_status',args)).status,'answered');
  await call('agent_cancel',args);assert.equal((await call('agent_status',args)).status,'answered');
});

test('terminal worker row wins before the first poll on both cancellation paths',async t=>{
  for(const direct of [false,true]){
    const {run,rt,receipts,call}=await setup(t,()=>({status:'running',jobId:'done'}));
    const worker=rt.adapters.codex;
    worker.jobs={rows:new Map([['done',{status:'answered',done:Promise.resolve(),scope:'mcp-default'}]])};
    await run({});
    const args={agent:'codex',jobId:'done'};
    const result=direct?await rt.callTool('codex_worker_control',{action:'cancel',jobId:'done'}):await call('agent_cancel',args);
    assert.equal(result.requested,false);
    receipts.push({status:'answered',successVerified:true});
    assert.equal((await call('agent_status',args)).status,'answered');
  }
});

test('a late 503 during cancellation never authorizes another agent',async t=>{
  const {run,rt,receipts,call}=await setup(t,()=>({status:'running',jobId:'busy'}));
  const entered=Promise.withResolvers(),gate=Promise.withResolvers();
  rt.adapters.codex.cancel=async()=>{entered.resolve();return gate.promise};
  await run({});const args={agent:'codex',jobId:'busy'};
  const cancel=call('agent_cancel',args);await entered.promise;
  receipts.push({status:'failed',error:'HTTP 503'},{status:'failed',error:'HTTP 503'});
  try{
    const first=await call('agent_status',args);
    assert.equal(first.failover.mode,'block');
    assert.deepEqual((await call('failover_status')).pendingDecisions,[]);
  }finally{gate.resolve({requested:true});await cancel}
  assert.equal((await call('agent_status',args)).status,'cancelled');
  assert.deepEqual((await call('failover_status')).pendingDecisions,[]);
});

test('a terminal response during a refused cancellation fences later cancellation requests',async t=>{
  const {run,rt,receipts,call}=await setup(t,()=>({status:'running',jobId:'refused'}));
  const entered=Promise.withResolvers(),gate=Promise.withResolvers();
  let cancels=0;
  rt.adapters.codex.cancel=async()=>{cancels++;entered.resolve();return gate.promise};
  await run({});const args={agent:'codex',jobId:'refused'};
  const cancel=call('agent_cancel',args);await entered.promise;
  receipts.push({status:'answered',successVerified:true});
  try{assert.equal((await call('agent_status',args)).status,'blocked')}
  finally{gate.resolve({requested:false});await cancel}
  assert.equal((await call('agent_cancel',args)).reason,'already_finished');
  assert.equal(cancels,1);
});

test('workflow callback arriving during manual stop cannot mark the step successful',async t=>{
  const jobId='finishing',conversationId='cancel-workflow';
  const {rt,call}=await setup(t,()=>({status:'running',jobId}));
  const done=Promise.withResolvers(),started=Promise.withResolvers(),gate=Promise.withResolvers(),polled=Promise.withResolvers();
  const worker=rt.adapters.codex;
  worker.jobs={rows:new Map([[jobId,{scope:'mcp-default',status:'running',done:done.promise}]])};
  worker.cancel=async()=>{started.resolve();return gate.promise};
  worker.status=async()=>{polled.resolve();return {status:'answered',successVerified:true,observedModel:primary.model}};
  const settings={conversationId,visibility:'background',trustLevel:'L3',goal:'test',
    workflow:{activePreset:'triple_parallel',lanes:{advisor1:primary}}};
  const {preview}=await call('workflow_run',{...settings,runAction:'preview'});
  const {run}=await call('workflow_run',{...settings,runAction:'start',previewId:preview.id,confirmation:'confirmed'});
  const binding={runId:run.runId,conversationId},nodeId='adv1Plan';
  await call('dispatch_agent',{...binding,nodeId,lane:'advisor1',agent:'codex',model:primary.model,
    readOnly:true,prompt:'test',failoverPolicy:{lockModel:true}});
  const stop=call('agent_cancel',{agent:'codex',jobId});
  await started.promise;done.resolve();await polled.promise;
  await new Promise(resolve=>setImmediate(resolve));
  gate.resolve({requested:true});await stop;
  const {run:after}=await call('workflow_run',{...binding,runAction:'status'});
  assert.equal(after.steps.find(s=>s.nodeId===nodeId).status,'failed');
  assert.deepEqual((await call('failover_status')).pendingDecisions,[]);
});
