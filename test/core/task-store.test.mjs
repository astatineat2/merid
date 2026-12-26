import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readdir, readFile, utimes, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { hostname, tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { withLock, TaskStore, atomicJson } from '../../core/task-store.mjs';

const now = Date.parse('2026-01-02T03:04:05Z');
async function fixture(t, age, host = hostname(), empty = false) {
  const root = await mkdtemp(join(tmpdir(), 'mutex-'));
  t.after(() => rm(root, {recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const lock = join(root, 'lock'); await mkdir(lock);
  const stamp = new Date(now - age);
  if (!empty) await writeFile(join(lock,'owner.json'),JSON.stringify({host, pid:12345, createdAt:stamp.toISOString()}));
  await utimes(lock,stamp,stamp);
  return {root,lock, opts:{ now:()=>now, waitMs:0, probe:()=>{throw Object.assign(new Error(),{code:'ESRCH'});} }};
}
for (const age of [999,1000,59999]) test(`dead local PID at ${age}ms`, async t=>{
  const {lock,opts}=await fixture(t,age);
  const run=withLock(lock,()=>42,opts);
  if(age<1000) { await assert.rejects(run,/busy/i); assert.deepEqual(await readdir(lock),['owner.json']); }
  else assert.equal(await run,42);
});
test('remote TTL never authorizes stealing; reports owner',async t=>{
  const {lock,opts}=await fixture(t,61000,'other-host');
  await assert.rejects(withLock(lock,()=>assert.fail(),{...opts,probe:()=>assert.fail()}),e=>['other-host','12345','2026-01-02T03:03:04.000Z'].every(x=>e.message.includes(x)));
  assert.deepEqual(await readdir(lock),['owner.json']);
});
test('live or unverifiable local PID survives TTL',async t=>{
  const {lock,opts}=await fixture(t,61000);
  for(const probe of [()=>{},()=>{throw Object.assign(new Error(),{code:'EPERM'});}])
    await assert.rejects(withLock(lock,()=>assert.fail(),{...opts,probe}),/running|unverifiable/i);
  assert.deepEqual(await readdir(lock),['owner.json']);
});
for (const age of [59000,61000]) test(`empty directory at ${age}ms`,async t=>{
  const {lock,opts}=await fixture(t,age,undefined,true);
  const run=withLock(lock,()=>42,opts);
  if(age<60000) await assert.rejects(run,/busy/i); else assert.equal(await run,42);
});
test('contenders reclaim once and serialize; exception releases lock',async t=>{
  const {lock,opts}=await fixture(t,1200); let active=0, count=0;
  await Promise.all(Array.from({length:10},()=>withLock(lock,async()=>{
    assert.equal(++active,1); await sleep(3); count++; active--;
  },{...opts,waitMs:3000,probe:pid=>pid===process.pid?undefined:opts.probe(pid)})));
  assert.equal(count,10); await assert.rejects(withLock(lock,()=>{throw Error('callback');}),/callback/);
  assert.equal(await withLock(lock,()=>1),1);
});
test('atomic replacement and indexed one-successor rule survive reopen',async t=>{
  const {root}=await fixture(t,0); const path=join(root,'nested','a.json');
  await atomicJson(path,{v:1}); await atomicJson(path,{v:2}); assert.deepEqual(JSON.parse(await readFile(path)),{v:2});
  const store=new TaskStore(root); await store.put({id:'p',status:'failed'});
  const results=await Promise.allSettled(['a','b'].map(id=>store.put({id,parentTaskId:'p'})));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const other=new TaskStore(root), id=await other.successor('p'); assert.equal((await other.get(id)).parentTaskId,'p');
  await assert.rejects(store.put({id,parentTaskId:'different'})); await assert.rejects(store.get('../escape'));
});

// Actual operating-system PID probe: abrupt exit deliberately skips withLock's finally.
test('a crashed subprocess leaves a reclaimable generation; no 60s wait',async t=>{
  const {root}=await fixture(t,0),lock=join(root,'crash-lock');
  const {execFile}=await import('node:child_process');
  const moduleURL=new URL('../../core/task-store.mjs',import.meta.url).href;
  const script=`import {withLock} from ${JSON.stringify(moduleURL)}; await withLock(process.argv[1],()=>process.exit(0));`;
  await new Promise((ok,no)=>execFile(process.execPath,['--input-type=module','-e',script,lock],{windowsHide:true},e=>e?no(e):ok()));
  const [marker]=await readdir(lock),owner=JSON.parse(await readFile(join(lock,marker)));assert.equal(owner.host,hostname());assert.notEqual(owner.pid,process.pid);
  assert.equal(await withLock(lock,()=>42,{now:()=>Date.parse(owner.createdAt)+1001,waitMs:0}),42);
});
test('unexpected lock contents are retained, never recursively removed',async t=>{
  const {lock,opts}=await fixture(t,120000,undefined,true);await writeFile(join(lock,'unrelated'),'keep');
  await assert.rejects(withLock(lock,()=>assert.fail(),opts),/retained/);assert.equal(await readFile(join(lock,'unrelated'),'utf8'),'keep');
});
test('interrupted index commit is replayed before serving readers',async t=>{
  const {root}=await fixture(t,0);const s=new TaskStore(root);await s.put({id:'parent'});
  const pending={id:'next',parentTaskId:'parent',status:'queued'};await atomicJson(s.index,{children:{':parent':'next'},pending});
  const recovered=new TaskStore(root);assert.equal(await recovered.successor('parent'),'next');assert.deepEqual(await recovered.get('next'),pending);assert.equal(JSON.parse(await readFile(s.index)).pending,null);
});
