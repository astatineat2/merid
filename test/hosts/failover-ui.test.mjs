import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposable,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {consoleOperations} from '../../hosts/console-operations.mjs';
import {consoleTools,createConsoleHandler} from '../../hosts/app-console.mjs';
import {createConsoleServer} from '../../hosts/web-console/server.mjs';
import {normalizeWorkflow} from '../../core/workflow-engine.mjs';
import {fallbackLockReason} from '../../hosts/mcp-app/src/workflow.js';
import {runWithFailover,evaluateFailoverGate,MODEL_RANK,EFFORT_RANK} from '../../core/failover-policy.mjs';

const primary={agent:'codex',model:'gpt-6.2-astra',effort:'high'};
const candidate={agent:'claude',model:'claude-sonnet',effort:'low',costGuard:'ask'};
async function fixture(t){
  const dir=await mkdtempDisposable(join(tmpdir(),'warp-failover-ui-'));
  t.after(()=>dir.remove());
  const workflow=normalizeWorkflow({failover:{enabled:true},lanes:{advisor1:{...primary,fallbacks:[candidate]}}});
  const rt={home:dir.path,adapters:{},callTool:async(name,{action})=>{
    assert.equal(name,'agent_orchestrate');assert.equal(action,'get_pipeline');return {pipeline:{workflow}};
  }};
  const run=(taskKey,dispatch)=>runWithFailover({home:rt.home,lane:'advisor1',scopeKey:'batch',taskKey,
    primary,fallbacks:[candidate],failoverConfig:workflow.failover,dispatch});
  return {rt,run};
}

test('console operations and app-only schema expose validated failover actions',async t=>{
  const {rt,run}=await fixture(t),ops=consoleOperations(rt),handle=createConsoleHandler(rt);
  assert.deepEqual((await ops.get('failover_status')()).pendingDecisions,[]);
  const props=consoleTools.find(x=>x.name==='app_console_action').inputSchema.properties;
  for(const action of ['failover_status','failover_restore_primary','failover_decide']){
    assert.ok(props.action.enum.includes(action));assert.ok(ops.has(action));
  }
  assert.deepEqual(props.candidate.required,['agent','model']);
  assert.deepEqual(props.candidate.properties.effort,props.effort);
  assert.deepEqual(props.decision.enum,['approve','reject','host']);
  const action=(action,args)=>handle('app_console_action',{action,...args});
  assert.equal((await action('failover_status')).failover.enabled,true);
  assert.equal((await action('failover_restore_primary',primary)).restored,true);
  const {failover:{approvalId}}=await run('app-decision',async()=>({status:'failed',error:'HTTP 503'}));
  assert.equal((await action('failover_decide',{approvalId,decision:'reject',candidate})).entry.approvalId,approvalId);
  assert.deepEqual((await action('failover_status')).pendingDecisions,[]);
  for(const [name,args] of [['failover_status',{lane:'builder'}],['failover_restore_primary',{agent:'codex'}],
    ['failover_decide',{decision:'invalid'}],['failover_decide',{decision:'reject',candidate:{agent:'dsh'}}]]){
    await assert.rejects(action(name,args),{status:400});
  }
});

test('HTTP reads status, consumes scoped pending decisions and restores a takeover',async t=>{
  const {rt,run}=await fixture(t),app=createConsoleServer({runtime:rt});
  await app.start();try{
    const req=(path,body)=>fetch(new URL('api/failover/'+path,app.url),{method:body===undefined?'GET':'POST',
      headers:{authorization:'Bearer '+app.token,'content-type':'application/json',connection:'close'},body:JSON.stringify(body)});
    const ok=async(path,body)=>{const r=await req(path,body),data=await r.json();assert.equal(r.status,200,JSON.stringify(data));return data};
    assert.deepEqual((await ok('status')).pendingDecisions,[]);
    assert.equal((await req('status',{})).status,405);
    assert.equal((await req('status?unexpected=1')).status,400);
    assert.equal((await req('restore_primary')).status,405);
    assert.equal((await req('restore_primary',{agent:'host',model:'auto'})).status,400);
    assert.equal((await req('decide',{lane:'advisor1',decision:'reject'})).status,400);
    for(const decision of ['approve','host','reject']){
      const failed=await run(decision,async()=>({status:'failed',error:'HTTP 503'}));
      const [item]=(await ok('status')).pendingDecisions;
      assert.equal(item.id,failed.failover.approvalId);
      const args={approvalId:item.id,lane:item.lane,candidate:item.candidate,scopeKey:item.scopeKey,decision};
      assert.equal((await ok('decide',args)).entry.decision,decision);
      assert.equal((await req('decide',args)).status,400);
      if(decision==='approve'){
        await run(decision,async()=>({status:'answered'}));
        assert.equal(Object.values((await ok('status')).activeTakeovers)[0].to.agent,candidate.agent);
      }
      assert.equal((await ok('restore_primary',primary)).restored,true);
      assert.deepEqual((await ok('status')).activeTakeovers,{});
    }
  }finally{await app.stop()}
});

test('workflow uses DOM controls for fallback editing and live decisions',async()=>{
  const src=await readFile(new URL('../../hosts/mcp-app/src/workflow.js',import.meta.url),'utf8');
  assert.doesNotMatch(src,/innerHTML|outerHTML|insertAdjacentHTML/);
  assert.doesNotMatch(src,/按本机能力推荐备用|core\/standby\.mjs/);
  for(const marker of ['添加备用','costGuard','createModelPicker','failover_status','failover_restore_primary','failover_decide','createFallbackReminder'])assert.ok(src.includes(marker),marker);
});

test('fallback editor locks match the runtime cost gate, including defaults and unknown models',()=>{
  function compare(primary,fb){
    const {action}=evaluateFailoverGate({primary,candidate:{...fb,costGuard:'auto'},failure:{failoverEligible:true},oldWorkerStopped:true});
    assert.equal(Boolean(fallbackLockReason(primary,fb)),action!=='auto',JSON.stringify({primary,fb}));
  }
  const models=[...Object.keys(MODEL_RANK),'CLAUDE-OPUS-5-5','auto','custom'];
  for(const model of models)for(const other of models)compare({...primary,model},{...primary,model:other});
  for(const effort of Object.keys(EFFORT_RANK))for(const other of Object.keys(EFFORT_RANK))compare({...primary,effort},{...primary,effort:other});
  compare(primary,{...primary,agent:'claude'});
  assert.ok(fallbackLockReason({...primary,agent:'host'},{...primary,agent:'host'}));
});
