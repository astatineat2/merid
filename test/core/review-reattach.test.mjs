import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {RunLedger} from '../../core/run-ledger.mjs';
import {reviewStaged} from '../../core/staged-review.mjs';

const run=promisify(execFile);
const git=(cwd,...args)=>run('git',['-C',cwd,...args]);
async function fixture(t,content){
  const root=await mkdtemp(join(tmpdir(),'warp-review-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:10}));
  const repo=join(root,'repo');
  await git(root,'init','-q','repo');
  await git(repo,'config','user.email','t@example.com');await git(repo,'config','user.name','t');
  await writeFile(join(repo,'a.mjs'),'export const a=1;\n');await git(repo,'add','.');await git(repo,'commit','-qm','init');
  await writeFile(join(repo,'a.mjs'),content);await git(repo,'add','.');
  return {repo,ledger:new RunLedger(join(root,'home'))};
}
const passed=JSON.stringify({passed:true,findings:[],summary:'无问题'});
// 模拟适配器：run 返回运行中的任务；status 在 finishAfter 次轮询后给出结论
function fakeAdapter({finishAfter=Infinity,lost=false}={}){
  const calls={run:0,status:[]};let polls=0;
  return {calls,run:async()=>{calls.run++;return {status:'running',jobId:'job-'+calls.run};},
    status:async(_scope,jobId)=>{
      calls.status.push(jobId);
      if(lost)throw Error('Unknown job');
      if(++polls>=finishAfter)return {status:'answered',jobId,answer:passed};
      await new Promise(r=>setTimeout(r,40));
      return {status:'running',jobId};
    }};
}

test('审查等待超时后重试，接着等同一任务而不重复派发',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=2;\n');
  const dsh=fakeAdapter({finishAfter:3});
  const review=()=>reviewStaged({repo,config:{agent:'dsh',model:'m',reviewWaitMs:20},adapters:{dsh},ledger,scope:'test'});
  const first=await review();
  assert.equal(first.passed,false);
  assert.match(first.reason,/未在等待时间内/);
  let r=first;
  for(let i=0;i<5&&!r.passed;i++)r=await review();
  assert.equal(r.passed,true);
  assert.equal(dsh.calls.run,1,'只派发了一次审查任务');
  assert.ok(dsh.calls.status.every(id=>id==='job-1'));
});

test('查询不到审查任务时保留编号，迟到的成功回执可接回',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=3;\n');
  const dsh=fakeAdapter({lost:true});
  const review=()=>reviewStaged({repo,config:{agent:'dsh',model:'m',reviewWaitMs:20},adapters:{dsh},ledger,scope:'test'});
  assert.equal((await review()).passed,false);
  assert.equal((await review()).passed,false);
  dsh.status=async(_,id)=>{assert.equal(id,'job-1');return {status:'answered',answer:passed}};
  assert.equal((await review()).passed,true);
  assert.equal(dsh.calls.run,1);
});

test('补丁变化后不接回旧补丁的审查任务',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=4;\n');
  const dsh=fakeAdapter();
  const review=()=>reviewStaged({repo,config:{agent:'dsh',model:'m',reviewWaitMs:20},adapters:{dsh},ledger,scope:'test'});
  await review();
  await writeFile(join(repo,'a.mjs'),'export const a=5;\n');await git(repo,'add','.');
  await review();
  assert.equal(dsh.calls.run,2);
});

test('同一补丁的两次审查同时进入时只派发一个任务',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=6;\n');
  const dsh=fakeAdapter({finishAfter:2});
  const review=()=>reviewStaged({repo,config:{agent:'dsh',model:'m',reviewWaitMs:60000},adapters:{dsh},ledger,scope:'test'});
  const first=review();
  // 同时读取同一个 Git 索引，覆盖前后两次暂存树核验的并发路径。
  const second=review();
  const [a,b]=await Promise.all([first,second]);
  assert.equal(a.passed,true,a.reason);assert.equal(b.passed,true,b.reason);
  assert.equal(dsh.calls.run,1);
});

test('第二次还在读取 Git 时第一次已答复，重叠请求共享结果，之后复审重新派发',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=61;\n');
  const calls=[],reviews=[];
  const review=(extra={})=>reviewStaged({repo,ledger,scope:'same',config:{agent:'dsh',model:'m'},adapters:{dsh},...extra});
  const dsh={run:async(scope,{model,effort})=>{
    calls.push([scope,model,effort]);
    // 同步启动第二次预检，第一份答复在 Git 的异步读取完成前就绪。
    if(calls.length===1)reviews.push(review(),review({scope:'other'}),
      review({config:{agent:'dsh',model:'other'}}),review({config:{agent:'dsh',model:'m',effort:'high'}}));
    return {status:'answered',answer:passed};
  }};
  const first=await review();
  const rest=await Promise.all(reviews);
  assert.equal(first.passed,true,first.reason);
  assert.equal(rest.length,4);
  for(const r of rest){assert.equal(r.passed,true,r.reason);assert.equal(r.treeHash,first.treeHash)}
  assert.deepEqual(calls.sort(),[['same','m',undefined],['other','m',undefined],['same','other',undefined],['same','m','high']].sort());
  assert.equal((await review()).passed,true);
  assert.equal(calls.length,5);
});

test('重叠请求共享不通过的结论，不把旧结论延用到新补丁',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=62;\n');
  let n=0,second;
  const review=()=>reviewStaged({repo,ledger,scope:'reject',config:{agent:'dsh',model:'m'},adapters:{dsh}});
  const dsh={run:async()=>{
    if(++n===1)second=review();
    return {status:'answered',answer:n===1?'{"passed":false,"findings":[{"severity":"P1","message":"block"}]}':passed};
  }};
  const a=await review(),b=await second;
  assert.equal(n,1);assert.equal(a.passed,false);assert.deepEqual(b.findings,a.findings);
  await writeFile(join(repo,'a.mjs'),'export const a=63;\n');await git(repo,'add','.');
  const c=await review();
  assert.equal(c.passed,true);assert.notEqual(c.treeHash,a.treeHash);assert.equal(n,2);
});

test('旧审查尚在写回执时，新的暂存树独立派发；写完后同树也可主动复审',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=64;\n');
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let sent=0;
  const dsh={run:async()=>{sent++;return {status:'answered',answer:passed}}};
  const review=journal=>reviewStaged({repo,ledger:journal,scope:'trees',config:{agent:'dsh',model:'m'},adapters:{dsh}});
  const first=review({append:async()=>{entered.resolve();await release.promise}});
  try{
    await Promise.race([entered.promise,first.then(()=>assert.fail('未记录初次回执'))]);
    const same=await review(ledger);
    assert.equal(same.passed,true);assert.equal(sent,1);
    await writeFile(join(repo,'a.mjs'),'export const a=65;\n');await git(repo,'add','.');
    const changed=await review(ledger);
    assert.equal(changed.passed,true);assert.notEqual(changed.treeHash,same.treeHash);assert.equal(sent,2);
  }finally{release.resolve();await first}
  assert.equal((await review(ledger)).passed,true);assert.equal(sent,3);
});

test('重叠审查共用待核编号，下一次查询仅接回原任务',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=66;\n');
  let sent=0,second,polls=0;
  const review=()=>reviewStaged({repo,ledger,scope:'pending',config:{agent:'dsh',model:'m'},adapters:{dsh}});
  const dsh={run:async()=>{if(++sent===1)second=review();return {status:'unknownSubmission',jobId:'only'}},
    status:async(_,id)=>{polls++;assert.equal(id,'only');return {status:'answered',answer:passed}}};
  const a=await review(),b=await second;
  assert.equal(a.passed,false);assert.equal(b.passed,false);assert.equal(a.pendingReview.jobId,'only');
  assert.deepEqual(a.pendingReview,b.pendingReview);assert.equal(polls,0);
  assert.equal((await review()).passed,true);assert.equal(polls,1);assert.equal(sent,1);
});

test('预检或保存检查点期间取消，不向代理发送请求',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=67;\n');
  const dsh=fakeAdapter({finishAfter:1});
  for(const stage of ['preflight','checkpoint']){
    const controller=new AbortController(),reason=Error('cancel '+stage);
    const transport={signal:controller.signal};
    let checkpoints=0;
    if(stage==='checkpoint')transport.checkpoint=async()=>{checkpoints++;controller.abort(reason)};
    const request=reviewStaged({repo,ledger,scope:stage,config:{agent:'dsh',model:'m'},adapters:{dsh},transport});
    if(stage==='preflight')controller.abort(reason);
    await assert.rejects(request,reason);
    assert.equal(checkpoints,stage==='checkpoint'?1:0);
    assert.equal(dsh.calls.run,0);assert.deepEqual(dsh.calls.status,[]);
  }
});

test('取消合并等待的调用方，原审查仍可正常完成',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=68;\n');
  const started=Promise.withResolvers(),release=Promise.withResolvers(),joined=Promise.withResolvers();
  const controller=new AbortController(),reason=Error('stop waiting');
  let sent=0;
  const dsh={run:async()=>{sent++;started.resolve();await release.promise;return {status:'answered',answer:passed}}};
  const review=transport=>reviewStaged({repo,ledger,scope:'join',config:{agent:'dsh',model:'m'},adapters:{dsh},transport});
  const owner=review();
  try{
    await Promise.race([started.promise,owner.then(()=>assert.fail('未发起审查'))]);
    const other=review({signal:controller.signal,checkActive:()=>{joined.resolve();controller.signal.throwIfAborted()}});
    await joined.promise;
    await new Promise(resolve=>setImmediate(resolve));
    controller.abort(reason);
    await assert.rejects(other,reason);
  }finally{release.resolve()}
  assert.equal((await owner).passed,true);assert.equal(sent,1);
});

test('状态查询临时失败时保留任务，下次重试接回而不重新派发',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=7;\n');
  const dsh=fakeAdapter({finishAfter:4});let flaky=1;
  const status=dsh.status;
  dsh.status=async(...args)=>{if(flaky-->0)throw Error('连接中断');return status(...args);};
  const review=()=>reviewStaged({repo,config:{agent:'dsh',model:'m',reviewWaitMs:20},adapters:{dsh},ledger,scope:'test'});
  const first=await review();
  assert.equal(first.passed,false);
  let r=first;
  for(let i=0;i<6&&!r.passed;i++)r=await review();
  assert.equal(r.passed,true);
  assert.equal(dsh.calls.run,1);
});

test('不同调用 scope 审查同一补丁时不共享任务',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=8;\n');
  const dsh=fakeAdapter();
  const review=scope=>reviewStaged({repo,config:{agent:'dsh',model:'m',reviewWaitMs:20},adapters:{dsh},ledger,scope});
  await review('甲');await review('乙');
  assert.equal(dsh.calls.run,2);
});

test('续等时状态查询返回空结果则报错并保留原任务',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=9;\n');
  const dsh=fakeAdapter({finishAfter:3});let empty=0;
  const status=dsh.status;
  dsh.status=async(...args)=>{if(++empty===2)return undefined;return status(...args);};
  const review=()=>reviewStaged({repo,config:{agent:'dsh',model:'m',reviewWaitMs:20},adapters:{dsh},ledger,scope:'test'});
  let r=await review();
  for(let i=0;i<8&&!r.passed;i++)r=await review();
  assert.equal(r.passed,true);
  assert.equal(dsh.calls.run,1);
});

test('连续轮询未返回任务编号时沿用本次查询的编号',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=10;\n');
  const ids=[];
  const dsh={run:async()=>({status:'running',jobId:'原任务'}),status:async(_scope,id)=>{
    ids.push(id);
    if(ids.length===1)return {status:'running',jobId:'新编号'};
    return ids.length===2?{status:'running'}:{status:'answered',answer:passed};
  }};
  const r=await reviewStaged({repo,config:{agent:'dsh',model:'m'},adapters:{dsh},ledger,scope:'test'});
  assert.equal(r.passed,true);
  assert.deepEqual(ids,['原任务','新编号','新编号']);
});

test('查询审查任务遇到 503 时不派发备用也不误记模型失败',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=11;\n');
  const dsh=fakeAdapter();let fallback=0;
  dsh.status=async()=>{throw Error('HTTP 503')};
  const claude={run:async()=>{fallback++;return {status:'answered',answer:passed}}};
  const review=()=>reviewStaged({repo,home:join(repo,'..','home'),ledger,scope:'flaky',adapters:{dsh,claude},
    config:{agent:'dsh',model:'m',fallbacks:[{agent:'claude',model:'claude-opus'}]},failover:{enabled:true}});
  const first=await review();assert.equal(first.passed,false);assert.notEqual(first.failover?.mode,'ask');
  dsh.status=async()=>({status:'answered',answer:passed});
  assert.equal((await review()).passed,true);assert.equal(dsh.calls.run,1);assert.equal(fallback,0);
});

test('不支持查询时由人工按补丁解除等待，过期确认与解除本身都不发起审查',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=12;\n');
  const dsh=fakeAdapter();delete dsh.status;
  const review=(extra={})=>reviewStaged({repo,config:{agent:'dsh',model:'m'},adapters:{dsh},ledger,scope:'manual',...extra});
  const first=await review(),second=await review();
  assert.equal(second.pendingReview.canPoll,false);
  const releasePendingId=second.pendingReview.approvalId;
  assert.match((await review({releasePendingId})).reason,/blocked/);
  assert.match((await review({releasePendingId:first.pendingReview.approvalId,releaseConfirmed:true})).reason,/blocked/);
  assert.match((await review({releasePendingId,releaseConfirmed:true})).reason,/released/);
  assert.match((await review({releasePendingId,releaseConfirmed:true})).reason,/blocked/);
  assert.equal(dsh.calls.run,1);await review();assert.equal(dsh.calls.run,2);
});

test('首次提交超时且没有任务编号时同补丁重试不会重复发送',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=13;\n');let sent=0;
  const dsh={run:async()=>{sent++;throw Error('ETIMEDOUT')},status:async()=>assert.fail('没有任务编号')};
  const review=()=>reviewStaged({repo,config:{agent:'dsh',model:'m'},adapters:{dsh},ledger,scope:'timeout'});
  assert.equal((await review()).pendingReview.canPoll,false);
  assert.equal((await review()).passed,false);assert.equal(sent,1);
});

test('适配器返回超时标志而非抛错时也必须保留原审查，不接受超时附带的结论',async t=>{
  const {repo,ledger}=await fixture(t,'export const a=14;\n');let sent=0;
  const dsh={run:async()=>{sent++;return {status:'answered',timeout:true,answer:passed,jobId:'late'}},
    status:async(_,id)=>{assert.equal(id,'late');return {status:'answered',answer:passed}}};
  const review=()=>reviewStaged({repo,config:{agent:'dsh',model:'m'},adapters:{dsh},ledger,scope:'flag'});
  const first=await review();
  assert.equal(first.passed,false);
  assert.equal(first.pendingReview.jobId,'late');
  assert.equal((await review()).passed,true);
  assert.equal(sent,1);
});
