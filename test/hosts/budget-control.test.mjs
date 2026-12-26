import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposable} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {consoleOperations} from '../../hosts/console-operations.mjs';

async function fixture(t){
  const dir=await mkdtempDisposable(join(tmpdir(),'warp-cost-'));t.after(async()=>{
    for(let i=0;;i++)try{return await dir.remove()}catch(e){
      if(i>=4||!['EBUSY','ENOTEMPTY','EPERM'].includes(e.code))throw e;
      await new Promise(resolve=>setTimeout(resolve,80));
    }
  });
  const home=dir.path,calls=[];
  const fake={async run(scope,options){
    calls.push(options);assert.equal(options.budget,undefined);
    if(options.prompt==='timeout')throw Error('timeout');
    if(options.prompt==='async')return {status:'running',jobId:'job'};
    return {status:'answered',answer:'WARP-OK',costUsd:0.15};
  },async status(){return {jobId:'job',status:'answered',costUsd:0.25}}};
  const rt=await createMcpRuntime({config:{stateHome:home,telemetryHome:home},configDir:home,
    adapters:{codex:fake,claude:fake,desktop:fake,dsh:fake,agy:fake}});
  const ops=consoleOperations(rt);
  const app=(action,args={})=>rt.callTool('app_console_action',{action,...args});
  const configure=(policy,repoPath)=>app('budget_configure',{acknowledged:true,policy:{mode:'strict',basis:'cc_usd',limit:1,...policy},repoPath});
  const view=()=>ops.get('budget_snapshot')({});
  const run=(budget,extra={})=>rt.callTool('codex_worker_run',{prompt:'test',model:'demo',budget,...extra});
  return {home,rt,calls,ops,app,configure,view,run};
}
const budget=(requestId,bound=0.6)=>({requestId,bound});

test('paid worker, desktop, model test and agent share a limit across App and Web',async t=>{
  const {rt,calls,app,configure,view,run,ops}=await fixture(t);
  await run();calls.length=0;
  await configure({});
  assert.equal((await run(undefined,{dryRun:true})).dryRun,true);
  await assert.rejects(run(),/invalid_request_id/);
  await assert.rejects(run(budget('zero',0)),/unreliable_bound/);
  await run(budget('worker'));
  await assert.rejects(run(budget('worker')),/duplicate_request/);
  await assert.rejects(rt.callTool('codex_desktop',{action:'send',threadId:'demo',prompt:'send',budget:budget('desktop')}),/project_limit/);
  await assert.rejects(rt.callTool('agent_orchestrate',{action:'dispatch_agent',agent:'claude',prompt:'test',budget:budget('agent')}),/project_limit/);
  const result=await ops.get('model_probe')({agent:'codex',model:'demo',acknowledged:true,budget:budget('probe')});
  assert.equal(result.probe.status,'failure');assert.equal(calls.length,1);
  const before=await view();assert.equal(before.estimated,0.15);assert.equal(before.reserved,0.45);
  assert.equal(before.available,0.4);
  const bill={kind:'actual',requestId:'worker',amount:0.3,basis:'cc_usd',billId:'invoice-1'};
  await assert.rejects(app('budget_reconcile',{bill}),/确认/);
  await app('budget_reconcile',{acknowledged:true,bill});
  await assert.rejects(app('budget_reconcile',{acknowledged:true,bill}),/duplicate_bill/);
  assert.equal((await view()).available,0.7);
  await run(budget('next'));assert.equal(calls.length,2);
});

test('ambiguous execution stays reserved and project attribution cannot be omitted',async t=>{
  const {home,ops,configure,run}=await fixture(t);
  await configure({basis:'cny'},home);
  await assert.rejects(run(budget('missing')),/project_required/);
  await assert.rejects(run(budget('usd'),{repo:home}),/basis_mismatch/);
  await assert.rejects(run({...budget('ambiguous'),basis:'cny'},{repo:home,prompt:'timeout'}),/timeout/);
  const view=await ops.get('budget_snapshot')({repoPath:home});
  assert.equal(view.available,0.4);assert.equal(view.unknownCount,1);
  await assert.rejects(ops.get('budget_reconcile')({acknowledged:true,bill:{kind:'actual',amount:0,basis:'cny',billId:'x',requestId:'ambiguous'}}),/项目/);
});

test('a later adapter status updates the estimate without double counting',async t=>{
  const {rt,configure,view,run}=await fixture(t);
  await configure({});await run(budget('job'),{prompt:'async'});
  assert.equal((await view()).reserved,0.6);
  await rt.adapters.codex.status('mcp-default','job');
  const snapshot=await view();assert.equal(snapshot.reserved,0.35);assert.equal(snapshot.estimated,0.25);
});

import {refreshPool} from '../../hosts/subscriptions.mjs';
const pool={provider:'codex',account:'current',plan:'pro',scope:'local',channels:['codex','desktop'],ttlMs:600000};
const manual=()=>({capturedAt:Date.now(),windows:[{name:'5h',unit:'%',value:80,direction:'used',limit:100}]});
test('pool binding alone cannot bypass cash controls, an explicit subscription-only route checks every window',async t=>{
  const {rt,app,configure,run,calls,view}=await fixture(t);
  await configure({limit:0});
  const {id}=await app('subscription_save',{pool,acknowledged:true});
  await app('subscription_update',{id,snapshot:manual(),acknowledged:true});
  const booking={requestId:'test',poolId:id,units:{'5h':15}};
  await assert.rejects(run(booking),/unverified_subscription_route/);
  rt.config.subscriptionRoutes={codex:{subscriptionOnly:true,poolId:id}};
  await run(booking);
  await assert.rejects(run({...booking,requestId:'next'}),/insufficient_quota/);
  await assert.rejects(run(budget('cash')),/unverified_subscription_route/);
  const {pools}=await app('subscription_list');assert.equal(pools[0].windows[0].available,5);
  assert.equal((await view()).used,0);assert.equal(calls.length,1);
});

test('builtin requests an uncached quota, fails closed for a different plan and keeps its timestamp',async t=>{
  const {rt,app}=await fixture(t);
  const {id}=await app('subscription_save',{pool,acknowledged:true});
  let planType='pro';rt.adapters.codex.quota=async({fresh})=>{
    assert.ok(fresh);return {rateLimits:{planType,primary:{windowDurationMins:300,usedPercent:78}}};
  };
  const read=()=>app('subscription_refresh',{id,method:'builtin',acknowledged:true});
  const result=await read();assert.equal(result.windows[0].remaining,22);
  planType='other';const failed=await read();assert.equal(failed.status,'unknown');
  assert.equal(failed.capturedAt,result.capturedAt);assert.equal(failed.failed,true);
});

test('custom usage field mapping checks account, rejects browser pages and times out without forgetting the last valid snapshot',async t=>{
  const {rt,app}=await fixture(t);
  const saved=await app('subscription_save',{pool,acknowledged:true});
  rt.config.quotaSources={[saved.id]:{url:'https://quota.example.com/v1/usage',officialOrigin:'https://quota.example.com',
    fields:{account:'user.id',plan:'plan',scope:'scope',capturedAt:'at'},windows:[{name:'week',unit:'credits',direction:'remaining',value:'remaining'}]}};
  const data={user:{id:'current'},plan:'pro',scope:'local',at:Date.now(),remaining:11};
  const read=request=>refreshPool(rt,saved,'custom',{request,timeout:50});
  const good=await read(async(url,opts)=>{assert.equal(opts.redirect,'error');assert.equal(opts.credentials,'omit');return Response.json(data)});
  assert.equal(good.status,'available');assert.equal(good.windows[0].remaining,11);
  for(const request of [async()=>Response.json({...data,user:{id:'different'}}),async()=>new Response('<html>'),()=>new Promise(()=>{})]){
    const bad=await read(request);assert.ok(bad.failed);assert.equal(bad.status,'unknown');assert.equal(bad.capturedAt,good.capturedAt);
  }
});

import {mkdir} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
test('CC Switch confirmation uses the exact local row with its own amount and token breakdown',async t=>{
  const {app,home,run,configure}=await fixture(t);
  await configure({});await run(budget('paid'));
  const path=join(home,'.cc-switch');await mkdir(path);
  const db=new DatabaseSync(join(path,'cc-switch.db'));
  db.exec(`CREATE TABLE proxy_request_logs(request_id, total_cost_usd, input_tokens,output_tokens,cache_read_tokens,
    cache_creation_tokens,created_at,model,request_model,cost_multiplier,pricing_model);
    INSERT INTO proxy_request_logs VALUES ('bill-1','0.211',7,8,11,13,1000,'demo','demo',1.5,'base');`);db.close();
  const pay=billId=>app('budget_reconcile',{acknowledged:true,bill:{requestId:'paid',billId,kind:'actual',source:'cc-switch',basis:'cc_usd',amount:0}});
  await assert.rejects(pay('missing'),/未找到/);
  const result=await pay('bill-1');assert.equal(result.settled,0.211);assert.equal(result.history.at(-1).usage.cacheRead,11);
});
