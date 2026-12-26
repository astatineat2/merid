import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { enqueueManaged, readManager, runManager } from '../../core/pipeline-manager.mjs';
import { withLock } from '../../core/task-store.mjs';
import { setTimeout as delay } from 'node:timers/promises';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'pipeline-manager-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return home;
}

function clock() {
  let current = 0;
  const waits = [];
  return {
    waits,
    now: () => current,
    sleep: async ms => {
      waits.push(ms);
      current += ms;
    },
  };
}

test('read is side-effect free, IDs are validated, and concurrent enqueue deduplicates', async t => {
  const home = await fixture(t);
  assert.deepEqual(await readManager(home), { owner: null, tasks: [] });
  await assert.rejects(enqueueManaged(home, '../escape'), /Invalid file identifier/);
  assert.deepEqual(await readdir(home), []);
  const results = await Promise.all(Array.from({ length: 8 }, () => enqueueManaged(home, 'one')));
  assert.equal(results.filter(result => result.added).length, 1);
  assert.deepEqual((await readManager(home)).tasks, [{ id: 'one', status: 'queued' }]);
});

test('concurrent runners elect one, and a pending launch does not block enqueue or dispatch', { timeout: 8000 }, async t => {
  const home = await fixture(t);
  await enqueueManaged(home, 'first');
  const entered = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  const controller = new AbortController();
  const launched = [];
  const statuses = new Map();
  const options = {
    idleMs: 0,
    pollMs: 5,
    signal: controller.signal,
    inspect: id => ({ id, status: statuses.get(id) ?? 'queued' }),
    async launch(id) {
      launched.push(id);
      assert.equal((await readManager(home)).tasks.find(task => task.id === id).status, 'dispatching');
      if (id === 'first') {
        entered.resolve();
        return receipt.promise;
      }
      statuses.set('first', 'succeeded');
      statuses.set('second', 'succeeded');
      receipt.resolve({ pid: 101 });
      return { pid: 102 };
    },
  };
  const winner = runManager(home, options);
  const loser = runManager(home, options);
  const runners = [winner, loser];
  try {
    assert.deepEqual(await Promise.race(runners), { status: 'already-running' });
    await entered.promise;
    assert.equal((await readManager(home)).owner.pid, process.pid);
    assert.deepEqual(await enqueueManaged(home, 'second'), { id: 'second', added: true });
    const outcomes = await Promise.all(runners);
    assert.equal(outcomes.filter(result => result.status === 'idle').length, 1);
  } finally {
    controller.abort();
    await Promise.allSettled(runners);
  }
  assert.deepEqual(launched, ['first', 'second']);
  const final = await readManager(home);
  assert.equal(final.owner, null);
  assert.deepEqual(final.tasks.map(task => [task.id, task.status, task.launchPid]), [
    ['first', 'succeeded', 101],
    ['second', 'succeeded', 102],
  ]);
});

test('a killed manager is replaced without replaying its durable intent; later runs read late status', { timeout: 8000 }, async t => {
  const home = await fixture(t);
  await enqueueManaged(home, 'crashed');
  const managerUrl = new URL('../../core/pipeline-manager.mjs', import.meta.url).href;
  const script = `
    import { runManager } from ${JSON.stringify(managerUrl)};
    await runManager(process.argv[1], {
      inspect: id => ({ id, status: 'queued' }),
      launch: async () => {
        process.send('dispatching');
        return new Promise(() => {});
      },
      pollMs: 10, receiptMs: 10, now: () => 100,
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, home], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exit = once(child, 'exit');
  try {
    const [message] = await Promise.race([once(child, 'message'), exit]);
    assert.equal(message, 'dispatching');
    const before = await readManager(home);
    assert.equal(before.owner.pid, child.pid);
    assert.equal(before.tasks[0].status, 'dispatching');
    assert.equal(before.tasks[0].receiptDeadline, 110);
    assert.deepEqual(await runManager(home, { inspect: assert.fail, launch: assert.fail }), {
      status: 'already-running',
    });
  } finally {
    child.kill();
    await exit;
  }

  const launch = t.mock.fn();
  const outcome = await runManager(home, {
    inspect: id => ({ id, status: 'queued' }), launch, idleMs: 0, now: () => 110,
  });
  assert.deepEqual(outcome, { status: 'idle' });
  const manual = (await readManager(home)).tasks[0];
  assert.equal(manual.status, 'needsAttention');
  assert.equal(manual.reason, 'dispatch_receipt_timeout');
  assert.equal(manual.intentAt, 100);
  assert.deepEqual(await enqueueManaged(home, 'crashed'), { id: 'crashed', added: false });

  let inspections = 0;
  let observedPid;
  await runManager(home, {
    ...clock(),
    idleMs: 0,
    inspect: async id => {
      if (++inspections === 1) return { id, status: 'running', pid: 123 };
      observedPid = (await readManager(home)).tasks[0].pid;
      return { id, status: 'succeeded' };
    },
    launch,
  });
  assert.equal(observedPid, 123);
  assert.equal((await readManager(home)).tasks[0].status, 'succeeded');
  assert.equal(launch.mock.callCount(), 0);
});

test('an unknown launch receipt times out and a late PID cannot authorize another launch', async t => {
  const home = await fixture(t);
  const receipt = Promise.withResolvers();
  const launch = t.mock.fn(() => receipt.promise);
  const time = clock();
  await enqueueManaged(home, 'late');
  await runManager(home, {
    ...time,
    pollMs: 5, receiptMs: 5, idleMs: 5,
    inspect: id => ({ id, status: 'queued' }),
    launch,
    async sleep(ms) {
      if (time.now() === 5) {
        assert.equal((await readManager(home)).tasks[0].status, 'needsAttention');
        receipt.resolve({ pid: 123 });
      }
      await time.sleep(ms);
    },
  });
  const [task] = (await readManager(home)).tasks;
  assert.equal(task.status, 'needsAttention');
  assert.equal(task.launchPid, 123);
  assert.equal(launch.mock.callCount(), 1);
});

test('manual stop before and after dispatch is terminal, including after re-enqueue', async t => {
  const home = await fixture(t);
  await enqueueManaged(home, 'stopped-before');
  await enqueueManaged(home, 'stopped-after');
  let stopped = false;
  const launch = t.mock.fn(async () => {
    stopped = true;
    return { pid: 123 };
  });
  const inspect = t.mock.fn(id => id === 'stopped-before' || stopped
    ? { id, status: 'blocked', reason: '已请求停止' }
    : { id, status: 'queued' });
  await runManager(home, { ...clock(), inspect, launch, idleMs: 0 });
  assert.deepEqual(launch.mock.calls.map(call => call.arguments), [['stopped-after']]);
  assert.deepEqual((await readManager(home)).tasks.map(task => [task.status, task.reason]), [
    ['blocked', '已请求停止'], ['blocked', '已请求停止'],
  ]);
  const observed = inspect.mock.callCount();
  assert.equal((await enqueueManaged(home, 'stopped-before')).added, false);
  assert.equal((await enqueueManaged(home, 'stopped-after')).added, false);
  await runManager(home, { ...clock(), inspect, launch, idleMs: 0 });
  assert.equal(inspect.mock.callCount(), observed);
  assert.equal(launch.mock.callCount(), 1);
});

test('idle is 15 minutes by default and configurable', async t => {
  const home = await fixture(t);
  for (const [idleMs, waits] of [[undefined, [400000, 400000, 100000]], [3, [3]]]) {
    const time = clock();
    const outcome = await runManager(home, {
      ...time, idleMs, pollMs: 400000, inspect: assert.fail, launch: assert.fail,
    });
    assert.deepEqual(outcome, { status: 'idle' });
    assert.deepEqual(time.waits, waits);
    assert.equal((await readManager(home)).owner, null);
  }
});

test('idle handoff rechecks work enqueued after the poll snapshot', async t => {
  const home = await fixture(t);
  await enqueueManaged(home, 'old');
  const time = clock();
  let wakeup;
  const launch = t.mock.fn(async id => {
    if (id === 'old') throw Error('unknown launch outcome');
    return { pid: 321 };
  });
  const options = {
    ...time, idleMs: 5, pollMs: 5, receiptMs: 0, launch,
    async inspect(id) {
      if (id === 'old' && time.now() === 10 && !wakeup) {
        const enqueued = await enqueueManaged(home, 'new');
        const candidate = await runManager(home, options);
        wakeup = { enqueued, candidate };
      }
      return { id, status: id === 'new' && launch.mock.callCount() === 2 ? 'succeeded' : 'queued' };
    },
  };
  assert.deepEqual(await runManager(home, options), { status: 'idle' });
  assert.deepEqual(wakeup, {
    enqueued: { id: 'new', added: true },
    candidate: { status: 'already-running' },
  });
  assert.deepEqual(launch.mock.calls.map(call => call.arguments), [['old'], ['new']]);
  assert.deepEqual((await readManager(home)).tasks.map(task => task.status), ['needsAttention', 'succeeded']);
});

test('Windows manager resumes after a busy snapshot without repeating a launch',
  {skip:process.platform!=='win32',timeout:25000}, async t => {
  const home = await fixture(t);
  await enqueueManaged(home,'pending');
  const started = Promise.withResolvers();
  const launch = t.mock.fn(() => ({pid:123}));
  let hold, complete = false;
  try {
    const result = await runManager(home, {
      idleMs:0, pollMs:5, launch,
      inspect:id=>({id,status:complete?'succeeded':'queued'}),
      async sleep() {
        if (hold) return delay(5);
        hold = withLock(join(home,'pipeline-manager.json.lock'),async()=>{
          started.resolve();
          await delay(5600);
          complete = true;
        });
        await Promise.race([started.promise,hold]);
      }
    });
    assert.equal(result.status,'idle');
  } finally { await hold; }
  assert.equal(launch.mock.callCount(),1);
  const {owner,tasks} = await readManager(home);
  assert.equal(owner,null);
  assert.equal(tasks[0].status,'succeeded');
  assert.equal(tasks[0].launchPid,123);
});

test('Windows manager honors cancellation during snapshot contention',
  {skip:process.platform!=='win32',timeout:25000}, async t => {
  const home = await fixture(t);
  const controller = new AbortController();
  const started = Promise.withResolvers();
  let hold;
  try {
    const result = await runManager(home, {
      idleMs:1000, signal:controller.signal, inspect:assert.fail, launch:assert.fail,
      async sleep() {
        assert.equal(hold,undefined);
        hold = withLock(join(home,'pipeline-manager.json.lock'),async()=>{
          started.resolve();
          await delay(100);
          controller.abort();
          await delay(5450);
        });
        await Promise.race([started.promise,hold]);
      }
    });
    assert.equal(result.status,'aborted');
  } finally { await hold; }
  assert.equal((await readManager(home)).owner,null);
});

test('abort releases ownership so another candidate can take over', async t => {
  const home = await fixture(t);
  const controller = new AbortController();
  const outcome = await runManager(home, {
    inspect: assert.fail, launch: assert.fail, signal: controller.signal,
    sleep: async () => controller.abort(),
  });
  assert.deepEqual(outcome, { status: 'aborted' });
  assert.equal((await readManager(home)).owner, null);
  assert.deepEqual(await runManager(home, { inspect: assert.fail, launch: assert.fail, idleMs: 0 }), {
    status: 'idle',
  });
});

test('unreadable queued work ages into manual attention and never launches',async t=>{
  const home=await fixture(t);let clock=0,launches=0;
  await enqueueManaged(home,'missing');
  const result=await runManager(home,{inspect:()=>null,launch:()=>{launches++;},idleMs:0,pollMs:10,receiptMs:20,
    now:()=>clock,sleep:async ms=>{clock+=ms;if(clock>50)throw Error('did not exit');}});
  assert.equal(result.status,'idle');assert.equal(launches,0);
  const row=(await readManager(home)).tasks[0];
  assert.equal(row.status,'needsAttention');assert.equal(row.reason,'status_unavailable');
});


test('a non-returning status query pauses its row and a late status cannot launch it',async t=>{
  const home=await fixture(t);
  await enqueueManaged(home,'hung');
  await enqueueManaged(home,'ready');
  const pending=Promise.withResolvers(),started=Promise.withResolvers();
  const launched=[];
  let expire;
  const clock={now:()=>0,setTimeout(fn){expire=fn;return fn;},clearTimeout(){}};
  const run=runManager(home,{clock,inspectMs:7,idleMs:0,pollMs:1,
    inspect:id=>{
      if(id==='hung'){started.resolve();return pending.promise;}
      return {id,status:launched.includes(id)?'succeeded':'queued'};
    },
    launch:id=>{launched.push(id);}
  });
  await started.promise;
  expire();
  // The manager also observes paused rows on later passes. Allow a fresh lookup
  // to return queued, while the timed-out query is still resolving.
  pending.resolve({id:'hung',status:'queued'});
  assert.equal((await run).status,'idle');
  assert.deepEqual(launched,['ready']);
  const task=(await readManager(home)).tasks.find(row=>row.id==='hung');
  assert.equal(task.status,'needsAttention');
  assert.equal(task.timeout.category,'connection');
  assert.equal(task.timeout.limitMs,7);
  assert.match(task.message,/连接超时.*hung/);
});
