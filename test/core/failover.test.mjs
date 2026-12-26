import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import * as policy from '../../core/failover-policy.mjs';

const primary={agent:'codex',model:'gpt-6.2-astra',effort:'high'};
const candidate={agent:'codex',model:'gpt-6.2-sol',effort:'medium',costGuard:'auto'};
const host={agent:'host',model:'auto'};
const failure={category:'rate_limit',failoverEligible:true};
const gate=overrides=>policy.evaluateFailoverGate({primary,candidate,failure,oldWorkerStopped:true,...overrides});
const temp=async t=>{const home=await mkdtemp(join(tmpdir(),'warp-failover-')); t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50}));return home;};

test('failure classifier gives stop signals priority over opportunistic retries',()=>{
  const groups={rate_limit:[{status:429},{httpStatus:429},'rate limit','quota exceeded'],auth_or_billing:[{statusCode:401},'HTTP 402','403 forbidden','billing','429 insufficient_quota'],
    upstream_unavailable:['500','502','503','504','overloaded','service unavailable','model_not_found','deprecated'],
    network_or_timeout:['ECONNREFUSED','connect ECONNREFUSED: connection refused','ETIMEDOUT','ECONNRESET','timeout','network error',new Error('fetch failed')],process_crash:['crashed',{exitCode:1},'exited with code 2'],
    unknown_submission:[{unknownSubmission:true,status:503}],cancelled:['cancelled: timeout'],bad_request:['400','invalid_request','context_length_exceeded'],logic_or_review_reject:['review rejected','test failed','lint failed']};
  for(const [category,inputs] of Object.entries(groups))for(const input of inputs){const r=policy.classifyFailure(input);assert.equal(r.category,category,JSON.stringify(input));assert.equal(r.failoverEligible,!['unknown_submission','cancelled','bad_request','logic_or_review_reject'].includes(category));assert.ok(r.reason);}
  for(const input of ['unrecognized',{exitCode:1,refusal:'denied'},{exitCode:1,error:{type:'refusal'}},{status:400,message:'network error'}])assert.equal(policy.classifyFailure(input).failoverEligible,false);
  assert.equal(policy.classifyFailure('HTTP 503 timeout').ambiguousStop,true);
});

test('known catalog models have ordered tiers without treating arbitrary variants as known',()=>{
  for(const [low,high] of [['gpt-6.2-mini','gpt-6.2-astra'],['claude-sonnet-5-5','claude-opus-5-5'],
    ['deepseek-v4.1-flash','deepseek-v4.1-pro'],['Gemini 4 Neon Flash','Gemini 4 Neon High']]){
    assert.ok(Number.isInteger(policy.getModelRank(low)));assert.ok(policy.getModelRank(low)<policy.getModelRank(high));
  }
  for(const unknown of [null,'constructor','claude-sonnet-experimental','gpt-6.2-sol-preview'])assert.equal(policy.getModelRank(unknown),null);
});

test('only a safe same-agent downgrade can be automatic',()=>{
  assert.equal(gate({}).action,'auto');
  for(const override of [{failure:null},{failure:{failoverEligible:false}},{unknownSubmission:true},{workObserved:true},{oldWorkerStopped:false},{oldWorkerStopped:undefined},{requireTreeHash:true},{preTreeHash:'a',postTreeHash:'b'}])assert.equal(gate(override).action,'block');
  for(const override of [{trustLevel:'L1'},{candidate:{...candidate,costGuard:'ask'}},{primary:candidate,candidate:{...primary,costGuard:'auto'}},{primary:{...primary,model:'unknown'}},{candidate:{...candidate,model:'gpt-6.2-sol-unknown'}},{candidate:{...candidate,effort:'max'}}])assert.equal(gate(override).action,'ask');
  for(const trustLevel of ['L1','L2','L3']){const r=gate({candidate:{...candidate,agent:'claude'},trustLevel});assert.equal(r.action,'ask');assert.equal(r.lockedAskReason,'跨代理备用必须确认');}
  for(const [reviewer,level] of [[host,'hostSelf'],[primary,'sameModel'],[candidate,'sameBrand'],[{agent:'claude',model:'sonnet'},'full']])assert.equal(policy.checkReviewIndependence({builder:primary,reviewer}),level);
});

test('persistent health: concurrent failures, half-open boundary, success and manual restore',async t=>{
  const home=await temp(t),key=policy.modelHealthKey(primary),read=async now=>(await policy.readModelHealth(home,{now}))[key];
  await policy.recordModelSuccess(home,primary,{now:1});assert.equal((await read(1)).state,'closed');
  await Promise.all([1,2].map(()=>policy.recordModelFailure(home,primary,{reason:'Bearer secret '+'x'.repeat(9000),cooldownMinutes:1,now:2})));
  const open=await read(60001);assert.equal(open.state,'open');assert.equal(open.consecutiveFailures,2);assert.equal(open.openUntil,60002);assert.ok(open.lastError.length<9000);assert.doesNotMatch(await readFile(join(home,'model-health.json'),'utf8'),/Bearer secret/);
  assert.equal((await read(60002)).state,'half_open');await policy.recordModelSuccess(home,primary,{now:60003});assert.equal((await read(60003)).lastSuccessAt,60003);
  await policy.recordModelFailure(home,primary,{now:60004});await policy.restorePrimary(home,primary,{now:60005});const closed=await read(60005);assert.deepEqual([closed.state,closed.openUntil,closed.consecutiveFailures,closed.restoredAt],['closed',null,0,60005]);
});

test('selection skips only open circuits and stops at the first confirmation or block',()=>{
  const first={...primary,model:'unknown',costGuard:'auto'},fallbacks=[first,candidate],health={};
  const select=context=>policy.selectFailoverCandidate({primary,fallbacks,health,failure,context:{oldWorkerStopped:true,...context}});assert.equal(select().decision,'ask');
  health[policy.modelHealthKey(first)]={state:'open'};health[policy.modelHealthKey(candidate)]={state:'half_open'};
  assert.deepEqual(select().candidate,candidate);assert.equal(select().decision,'auto');assert.equal(select({workObserved:true}).decision,'block');
  health[policy.modelHealthKey(candidate)].state='open';assert.equal(select().decision,'none');
});

test('runWithFailover: auto downgrade, 1-shot task-bound cross-agent approval, concurrent race, and mutating safety',async t=>{
  const home=await temp(t),cfg={enabled:true,cooldownMinutes:10,maxSwitchesPerRun:3,unattended:'stop'};
  // 1. Read-only same-agent downgrade succeeds automatically and opens circuit for primary.
  const calls=[];
  const res=await policy.runWithFailover({
    home,lane:'advisor1',primary,fallbacks:[candidate],failoverConfig:cfg,
    dispatch:async target=>{calls.push(target.model);return target.model===primary.model?{status:'failed',error:'HTTP 429 rate limit'}:{status:'answered',answer:'ok-sol'};},
  });
  assert.deepEqual(calls,['gpt-6.2-astra','gpt-6.2-sol']);assert.equal(res.failover.mode,'auto');
  // 2. Mutating task with verified clean tree hash auto-switches; without tree hash requires explicit user confirmation.
  const mutAutoCalls=[];
  const mutAuto=await policy.runWithFailover({
    home,lane:'builder',primary,fallbacks:[candidate],isMutating:true,readTreeHash:async()=>'clean-tree-1',failoverConfig:cfg,
    dispatch:async target=>{mutAutoCalls.push(target.model);return {status:'answered',answer:'verified-tree-sol'};},
  });
  assert.deepEqual(mutAutoCalls,['gpt-6.2-sol']);assert.equal(mutAuto.failover.mode,'auto');
  await policy.restorePrimary(home,primary);
  const mutNoTree=await policy.runWithFailover({
    home,lane:'builder',primary,fallbacks:[candidate],isMutating:true,failoverConfig:cfg,
    dispatch:async ()=>({status:'failed',error:'HTTP 503',workerStopped:true}),
  });
  assert.equal(mutNoTree.failover.mode,'ask');assert.ok(mutNoTree.failover.approvalId);
  // 4. Cross-agent approval is 1-shot and strictly bound to taskKey (cannot be consumed by another task or twice).
  await policy.restorePrimary(home,primary);
  const cross={agent:'claude',model:'claude-sonnet',effort:'',costGuard:'auto'};
  const askRes=await policy.runWithFailover({home,lane:'advisor1',taskKey:'task-A',primary,fallbacks:[cross],failoverConfig:cfg,dispatch:async()=>({status:'failed',error:'HTTP 503'})});
  assert.equal(askRes.failover.mode,'ask');assert.ok(askRes.failover.approvalId);
  const race=await Promise.allSettled([
    policy.decidePendingFailover(home,{approvalId:askRes.failover.approvalId,decision:'approve',candidate:cross}),
    policy.decidePendingFailover(home,{approvalId:askRes.failover.approvalId,decision:'reject',candidate:cross}),
  ]);
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
  // Seed clean approved 1-shot for task-A and verify task-B cannot claim it, and task-A claims it only once.
  await policy.clearActiveTakeover(home,{lane:'advisor1'});
  const ask2=await policy.runWithFailover({home,lane:'advisor1',taskKey:'task-A',primary,fallbacks:[cross],failoverConfig:cfg,dispatch:async()=>({status:'failed',error:'HTTP 503'})});
  await policy.decidePendingFailover(home,{approvalId:ask2.failover.approvalId,decision:'approve',candidate:cross});
  const wrongTask=await policy.runWithFailover({home,lane:'advisor1',taskKey:'task-B',primary,fallbacks:[cross],failoverConfig:cfg,dispatch:async()=>({status:'answered'})});
  assert.equal(wrongTask.failover.mode,'ask');
  const rightCalls=[];
  const rightTask=await policy.runWithFailover({home,lane:'advisor1',taskKey:'task-A',primary,fallbacks:[cross],failoverConfig:cfg,dispatch:async t=>{rightCalls.push(t.agent);return {status:'answered'};}});
  assert.deepEqual(rightCalls,['claude']);assert.equal(rightTask.failover.mode,'approved');
  // Second call for task-A cannot reuse the consumed 1-shot approval!
  const replayTask=await policy.runWithFailover({home,lane:'advisor1',taskKey:'task-A',primary,fallbacks:[cross],failoverConfig:cfg,dispatch:async()=>({status:'answered'})});
  assert.equal(replayTask.failover.mode,'ask');
  // 5. Review independence blocks silent auto-downgrade to builder model; HTTP 504 without workerStopped blocks.
  const revHome=await temp(t);
  const revRes=await policy.runWithFailover({home:revHome,lane:'review',primary,fallbacks:[candidate],builder:candidate,failoverConfig:cfg,dispatch:async()=>({status:'failed',error:'HTTP 503'})});
  assert.equal(revRes.failover.mode,'ask');assert.match(revRes.failover.reason,/审查降级/);
  await policy.restorePrimary(revHome,primary);
  const g504=await policy.runWithFailover({home:revHome,lane:'advisor2',primary,fallbacks:[candidate],failoverConfig:cfg,dispatch:async()=>{throw Object.assign(new Error('HTTP 504 Gateway Timeout'),{status:504});}});
  assert.equal(g504.failover.mode,'block');
  // 6. Decision log redacts secrets and caps at 50 entries.
  for(let i=0;i<51;i++)await policy.recordFailoverDecision(revHome,{lane:'builder',decision:'approve',reason:'Bearer not-for-storage',sequence:i});
  const history=await policy.readFailoverDecisions(revHome);assert.equal(history.length,50);assert.equal(history[0].sequence,1);assert.equal(history.at(-1).sequence,50);
  assert.doesNotMatch(await readFile(join(revHome,'failover-decisions.json'),'utf8'),/not-for-storage/);
});

test('多跳降级以刚失败的模型为上限，升档不走无人值守接管',async t=>{
  const home=await temp(t),calls=[];
  const mini={...primary,model:'gpt-6.2-mini',costGuard:'auto'};
  const sol={...primary,model:'gpt-6.2-sol',costGuard:'auto'};
  const res=await policy.runWithFailover({home,lane:'advisor1',primary,fallbacks:[mini,sol],
    failoverConfig:{enabled:true,unattended:'host'},dispatch:async e=>{
      calls.push(e.model);return e.model===sol.model?{status:'answered'}:{status:'failed',error:'HTTP 503'};
    }});
  assert.deepEqual(calls,[primary.model,mini.model]);
  assert.equal(res.failover.mode,'ask');
  assert.equal(res.failover.candidate.model,sol.model);
  assert.match(res.failover.reason,/升档/);
});

const timeoutFailure={status:'failed',workerStopped:true,workObserved:false,error:'HTTP 504'};
const enabled={enabled:true,unattended:'host'};
test('a stopped local worker cannot establish that the upstream request did not run',async t=>{
  for(const patch of [{},{statusCode:503,error:'连接超时'},{statusCode:408,error:''},
    {statusCode:503,error:{code:'ECONNRESET'}},{error:'fetch failed'},
    {error:'HTTP 503',status:'unknownSubmission'},{error:{status:503,unknownSubmission:true}},
    {error:'HTTP 503',executed:true},{error:'HTTP 503',answer:'partial output'},
    {error:'HTTP 503',userStopped:true},{error:{status:503,cancelled:true}}]){
    const home=await temp(t),calls=[];
    const r=await policy.runWithFailover({home,primary,fallbacks:[candidate],failoverConfig:enabled,
      dispatch:async c=>{calls.push(c);return {...timeoutFailure,...patch}}});
    assert.deepEqual(calls,[primary],JSON.stringify(patch));
    assert.ok(!r.failover||r.failover.mode==='block');
    assert.deepEqual(await policy.readModelHealth(home),{});
  }
  assert.equal(gate({failure:policy.classifyFailure(timeoutFailure)}).action,'block');
});

test('an ambiguous fallback cannot cascade into another provider or host takeover',async t=>{
  const home=await temp(t),calls=[];
  const r=await policy.runWithFailover({home,primary,fallbacks:[candidate,host],failoverConfig:enabled,
    dispatch:async c=>{calls.push(c);if(c===primary)return {status:'failed',statusCode:429};
      throw Object.assign(new Error('ETIMEDOUT'),{workerStopped:true})}});
  assert.deepEqual(calls,[primary,candidate]);assert.equal(r.failover.mode,'block');
  assert.match(r.failover.reason,/执行/);
});

test('unchanged files and a late timeout do not grant permission to resubmit',async t=>{
  const home=await temp(t),meta={primary,executed:primary,lane:'builder',fallbacks:[candidate],isMutating:true,
    preTreeHash:'same',readTreeHash:async()=>'same'};
  const sync=await policy.runWithFailover({...meta,home,failoverConfig:enabled,dispatch:async()=>timeoutFailure});
  assert.equal(sync.failover.mode,'block');
  const late=await policy.settleAsyncFailover(home,meta,timeoutFailure,{failoverConfig:enabled});
  assert.equal(late.failover.mode,'block');assert.match(late.failover.reason,/执行/);
  assert.deepEqual((await policy.readFailoverState(home)).approvals,{});
  assert.deepEqual(await policy.readModelHealth(home),{});
});
