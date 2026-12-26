import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DispatchJournal} from '../../core/dispatch-journal.mjs';

const ref={projectKey:'project-1',taskId:'module-1',requestId:'r1',version:'v1',agent:'codex',role:'builder',threadId:null};
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'warp-recovery-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:5}));
  let time=100;
  const open=()=>new DispatchJournal(dir,{now:()=>time,ttlMs:100});
  return {open,advance:()=>{time+=100;}};
}

test('concurrent hosts grant one lease, expiry fences the prior host even with the same name',async t=>{
  const {open,advance}=await fixture(t),j=open();
  const outcomes=await Promise.allSettled([j.claim(ref,'a'),open().claim(ref,'b')]);
  assert.equal(outcomes.filter(r=>r.status==='fulfilled').length,1);
  const first=outcomes.find(r=>r.status==='fulfilled').value;
  advance();await assert.rejects(j.begin(first),/lease/);
  const next=await open().claim(ref,first.owner);
  assert.equal(next.generation,first.generation+1);
  await assert.rejects(j.begin(first),/lease/);
  assert.equal((await j.begin(next)).status,'sending');
});

test('a lost acknowledgement needs matching evidence and cannot submit twice',async t=>{
  const {open,advance}=await fixture(t),j=open();
  const sent=await j.begin(await j.claim(ref,'a'));advance();
  const recovering=await open().claim(ref,'b');
  assert.equal(recovering.status,'sending');
  await assert.rejects(j.begin(recovering),/transition/);
  const ack={...ref,threadId:'thread-1',jobId:'job-1'};
  await assert.rejects(j.ack(sent,ack),/lease/);
  for(const k of ['version','projectKey','requestId','taskId','agent','role'])
    await assert.rejects(j.ack(recovering,{...ack,[k]:'different'}),/mismatch/);
  const attached=await j.ack(recovering,ack);
  await assert.rejects(j.finish(attached,{...ack,threadId:'thread-2',status:'answered'}),/mismatch/);
  await assert.rejects(j.finish(attached,{...ack,jobId:'job-2',status:'answered'}),/mismatch/);
  await assert.rejects(j.finish(attached,{...ack,status:'running'}),/status/);
  await j.finish(attached,{...ack,status:'answered'});
  assert.equal((await open().inspect(ref)).status,'answered');
  advance();await assert.rejects(open().claim(ref,'c'),/terminal/);
});

test('a manual stop survives restarts and invalidates in-flight replies',async t=>{
  const {open,advance}=await fixture(t),j=open();
  const lease=await j.begin(await j.claim(ref,'host'));
  await open().stop(ref);
  await assert.rejects(j.ack(lease,{...ref,threadId:'t',jobId:'j'}),/lease|terminal/);
  advance();await assert.rejects(open().claim(ref,'host'),/terminal/);
  assert.equal((await j.inspect(ref)).status,'stopped');
});

test('request identity is immutable and a bound conversation cannot change',async t=>{
  const {open,advance}=await fixture(t),j=open(),target={...ref,threadId:'pinned'};
  const lease=await j.begin(await j.claim(target,'one'));
  await assert.rejects(j.ack(lease,{...target,threadId:'other',jobId:'j'}),/mismatch/);
  advance();
  for(const k of ['threadId','projectKey','taskId','agent','role','version'])
    await assert.rejects(open().claim({...target,[k]:'different'},'two'),/mismatch/);
});

test('a pre-send restart sends once, a lost reply is recovered by id, and a completed answer is reused',async t=>{
  const {open,advance}=await fixture(t),j=open();
  await j.claim(ref,'crashed');advance();
  let sends=0,lookups=0;
  const adapter={async submit(id){sends++;assert.equal(id,ref.requestId);throw Error('lost receipt');},
    async lookup(id){lookups++;assert.equal(id,ref.requestId);return {jobId:id,threadId:'one',status:'answered',answer:'done'};}};
  await assert.rejects(j.execute(ref,'worker',adapter),/lost receipt/);
  assert.equal((await j.inspect(ref)).status,'sending');
  const result=await open().execute(ref,'restart',adapter);
  assert.equal(result.status,'answered');assert.equal(result.summary,'done');
  assert.deepEqual(await open().execute(ref,'last',adapter),result);
  assert.equal(sends,1);assert.equal(lookups,1);
});

test('indeterminate submissions and mismatched job ids stay unresolved',async t=>{
  const {open}=await fixture(t);let sends=0;
  const api={async submit(){sends++;return {status:'unknownSubmission'};},
    async lookup(){return {status:'answered',threadId:'t',jobId:'other',answer:'wrong'};}};
  await assert.rejects(open().execute(ref,'a',api),/未确认/);
  await assert.rejects(open().execute(ref,'b',api),/mismatch/);
  assert.equal((await open().inspect(ref)).status,'sending');assert.equal(sends,1);
});

test('lost status poll resumes only the acknowledged job, not the sender',async t=>{
  const {open}=await fixture(t);let sends=0,polls=0;
  const api={async submit(id){sends++;return {jobId:id,threadId:'a',status:'running'};},
    async lookup(id){if(!polls++)throw Error('offline');return {status:'answered',threadId:'a',jobId:id,answer:'restored'};}};
  await assert.rejects(open().execute(ref,'a',api),/offline/);
  assert.equal((await open().inspect(ref)).status,'submitted');
  assert.equal((await open().execute(ref,'b',api)).summary,'restored');assert.equal(sends,1);
});

test('failed receipts can be recovered after a crash, stopped requests can never execute',async t=>{
  const {open}=await fixture(t);let count=0;
  const fail={async submit(jobId){count++;return {status:'failed',threadId:'failed-thread',jobId,error:'rejected'};}};
  const result=await open().execute(ref,'worker',fail);
  assert.equal(result.status,'failed');
  assert.deepEqual(await open().execute(ref,'new',fail),result);
  const stopped={...ref,requestId:'stopped'};
  await open().stop(stopped);
  await assert.rejects(open().execute(stopped,'new',fail),/terminal/);
  assert.equal(count,1);
});

test('a cancellation request or unknown worker stop is not proof of cancellation',async t=>{
  const {open}=await fixture(t);let sends=0;
  const api={async submit(jobId){sends++;return {jobId,status:'cancelled',workerStopped:false};},
    async lookup(jobId){return {jobId,status:'unknownSubmission'};}};
  await assert.rejects(open().execute(ref,'one',api),/未确认/);
  await assert.rejects(open().execute(ref,'two',api),/未确认/);
  assert.equal(sends,1);assert.equal((await open().inspect(ref)).status,'sending');
});
