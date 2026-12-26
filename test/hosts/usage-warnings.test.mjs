import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {refreshPool,withPools} from '../../hosts/subscriptions.mjs';
import {readNotices,updateNotices} from '../../core/workflow-notices.mjs';
import {budgetWarnings,poolWarnings} from '../../core/usage-warnings.mjs';

async function setup(t){
  const home=await mkdtemp(join(tmpdir(),'warp-warning-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:8}));
  let count=0;
  const codex={run:async()=>{count++;return {status:'answered',costUsd:0.1}},quota:()=>new Promise(()=>{})};
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home},adapters:{codex}});
  const app=(action,fields={})=>rt.callTool('app_console_action',{action,...fields});
  const send=(requestId,bound)=>rt.callTool('codex_worker_run',{prompt:'private body',model:'demo',budget:{task:'layout',requestId,bound}});
  return {home,rt,app,send,calls:()=>count};
}

test('task threshold reflects holds; denial is grouped in notices; reading and settling have no spurious side effects',async t=>{
  const {app,send,home,calls}=await setup(t);
  const config={acknowledged:true,policy:{mode:'strict',basis:'cc_usd',limit:10,tasks:{layout:1}}};
  assert.deepEqual((await app('budget_configure',config)).warnings,[]);
  await send('req-a',0.8);
  const view=()=>app('budget_snapshot');
  const a=await view();assert.equal(a.warnings.length,1);
  assert.equal(a.warnings[0].task,'layout');assert.equal(a.warnings[0].code,'budget_low');
  assert.equal(a.warnings[0].level,'warning');
  await updateNotices(home,'@global',{muted:true});
  for(let i=0;i<2;i++)await assert.rejects(send('req-b',0.3),/task_limit/);
  assert.equal(calls(),1);const list=await readNotices(home,'@global');
  assert.equal(list.muted,true);assert.equal(list.unread,1);assert.equal(list.items[0].count,1);
  assert.match(list.items[0].message,/layout/);assert.doesNotMatch(JSON.stringify(list),/private body/);
  await view();assert.deepEqual(await readNotices(home,'@global'),list);
  const settled=await app('budget_reconcile',{acknowledged:true,bill:{kind:'actual',requestId:'req-a',amount:0.1,basis:'cc_usd',billId:'a'}});
  assert.deepEqual(settled.warnings,[]);
  assert.deepEqual((await readNotices(home,'other')).items,[]);
});

test('unknown receipts do not spend a fictional zero; global and project limits are independent',()=>{
  const warnings=budgetWarnings({enabled:true,limit:100,remaining:90,available:0,global:{limit:20,remaining:0},requests:[
    {unknown:true,requestId:'req',task:'test'},{unknown:false,requestId:'ok'}]});
  assert.equal(warnings.filter(w=>w.scope==='project').length,0);
  assert.equal(warnings.find(w=>w.scope==='global').code,'budget_exhausted');
  assert.equal(warnings.find(w=>w.requestId==='req').task,'test');
  assert.equal(warnings.length,2);
  assert.equal(budgetWarnings({enabled:true,limit:0,remaining:0})[0].level,'critical');
  assert.equal(budgetWarnings({enabled:true,limit:0.1,remaining:0.020000001}).length,0);
  assert.equal(budgetWarnings({enabled:true,limit:1,remaining:null})[0].code,'budget_unknown');
});

test('one shared pool warning identifies the exhausted window; failed queries preserve the snapshot and stale values never look spendable',async t=>{
  const {app,rt,home}=await setup(t);
  const {id}=await app('subscription_save',{acknowledged:true,pool:{provider:'codex',account:'current',plan:'pro',scope:'local',channels:['codex','desktop'],ttlMs:600000}});
  const list=async()=>(await app('subscription_list')).pools;
  const windows=['5h','7d'].map((name,i)=>({name,unit:'%',direction:'used',value:i?100:50,limit:100}));
  const capturedAt=Date.now()-100;
  await app('subscription_update',{id,acknowledged:true,snapshot:{capturedAt,windows}});
  const [pool]=await list();assert.equal(pool.warnings.length,1);
  assert.equal(pool.warnings[0].window,'7d');assert.equal(pool.warnings[0].code,'window_exhausted');
  assert.equal(pool.warnings[0].poolId,id);
  const result=await refreshPool(rt,pool,'builtin',{timeout:10});
  assert.equal(result.failed,true);
  const [failed]=await list();assert.equal(failed.capturedAt,capturedAt);
  assert.deepEqual(failed.warnings.map(w=>w.code),['query_failed']);
  assert.ok(failed.windows.every(w=>w.available===null));
  assert.ok((await readNotices(home,'@global')).items.some(x=>x.message.includes('查询失败')));
  await app('subscription_update',{id,acknowledged:true,snapshot:{capturedAt:Date.now(),windows:windows.map(w=>({...w,value:20}))}});
  assert.deepEqual((await list())[0].warnings,[]);
  assert.equal(withPools(home,p=>p.list()[0].holds.length),0);
});

test('expired snapshot masks low and zero windows, unknown units and missing limits do not invent percentages',()=>{
  const pool={id:'s',windows:[{name:'day',available:0,limit:50,stale:true},{name:'week',available:null}]};
  assert.deepEqual(poolWarnings({...pool,stale:true}).map(x=>x.code),['snapshot_stale']);
  assert.equal(poolWarnings({id:'empty',windows:[]})[0].code,'quota_unknown');
  const current=poolWarnings({id:'s',windows:[{name:'a',available:2,limit:10},{name:'b',available:1,limit:null},{name:'c',available:null}]});
  assert.deepEqual(current.map(w=>w.code).sort(),['quota_unknown','window_low']);
});

test('a repository denial only notifies that project',async t=>{
  const {app,home,rt,calls}=await setup(t);
  const {project}=await app('budget_configure',{repoPath:home,acknowledged:true,policy:{mode:'strict',basis:'cc_usd',limit:1}});
  assert.notEqual(project,'@default');
  await assert.rejects(rt.callTool('codex_worker_run',{repo:home,prompt:'private',budget:{requestId:'task-a',task:'build',bound:2}}),/project_limit/);
  assert.equal(calls(),0);
  assert.equal((await readNotices(home,'@global')).unread,0);
  const notices=await readNotices(home,project);
  assert.equal(notices.unread,1);
  assert.match(notices.items[0].message,/build/);
});

test('aging holds remain visible without implying cancellation or automatic release',()=>{
  const at='2026-01-01T00:00:00.000Z',now=Date.parse(at)+3600000;
  const snapshot={requests:[{requestId:'old',task:'build',inFlight:true},{requestId:'closed',inFlight:false}],
    history:['old','closed'].map(requestId=>({kind:'reserve',requestId,at}))};
  assert.equal(budgetWarnings(snapshot,now-1).length,0);
  assert.deepEqual(budgetWarnings(snapshot,now).map(w=>w.requestId),['old']);
  const pool={id:'demo',windows:[{name:'week',available:50,limit:100}],
    holds:[{requestId:'old',reservedAt:Date.parse(at),finishedAt:null},{requestId:'done',reservedAt:Date.parse(at),finishedAt:now}]};
  assert.deepEqual(poolWarnings(pool,now).map(w=>w.requestId),['old']);
});
