import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicJson, readJson, safeId, withLock, LockBusyError } from './task-store.mjs';
import { PipelineTimeout, pipelineClock, positiveTimeout, waitForTransport } from './pipeline-timeouts.mjs';

const empty = () => ({ owner: null, tasks: [] });
const statePath = home => join(home, 'pipeline-manager.json');
const validPid = pid => Number.isSafeInteger(pid) && pid > 0;
const terminal = task => task.status === 'succeeded' || task.status === 'blocked';
const active = task => !terminal(task) && task.status !== 'needsAttention';
const pause = (ms, signal) => delay(ms, undefined, { signal });
const localHost = hostname();

function ownerAlive(owner) {
  if (owner.host.toLowerCase() !== localHost.toLowerCase()) return true;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    // An inaccessible PID remains owned. Only ESRCH proves it is gone.
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

function transaction(home, update) {
  const path = statePath(home);
  return withLock(path + '.lock', async () => {
    const state = await readJson(path, empty());
    const result = update(state);
    if (result !== undefined) await atomicJson(path, state);
    return result;
  });
}

export async function enqueueManaged(home, id) {
  safeId(id);
  const task = { id, status: 'queued' };
  const added = await transaction(home, state => {
    if (state.tasks.some(row => row.id === id)) return;
    state.tasks.push(task);
    return true;
  });
  return { id, added: added === true };
}

export async function readManager(home) {
  return readJson(statePath(home), empty());
}

async function observe(inspect, id) {
  try {
    const row = await inspect(id);
    if (row?.id === id && ['queued', 'running', 'succeeded', 'blocked'].includes(row.status)) return row;
  } catch (e) {
    if (e instanceof PipelineTimeout)
      return {status:'needsAttention',reason:'status_unavailable',message:e.message,timeout:e.timeout};
    // An unreadable status is inconclusive. In particular, it cannot authorize launch.
  }
}

function statusChange(task, actual, now, receiptMs) {
  if (terminal(task)) return;
  if (!actual && ['running','queued'].includes(task.status)) {
    if (task.missingSince == null) return {missingSince:now()};
    if (now()-task.missingSince >= receiptMs) return {status:'needsAttention',reason:'status_unavailable'};
    return;
  }
  if (actual && actual.status !== 'queued') {
    const pid = validPid(actual.pid) ? actual.pid : null;
    const reason = typeof actual.reason === 'string' ? actual.reason : null;
    if (actual.status !== task.status || pid !== task.pid || reason !== task.reason || task.missingSince!=null)
      return {status:actual.status,pid,reason,message:actual.message,timeout:actual.timeout,
        ...(task.missingSince!=null?{missingSince:null}:{})};
    return;
  }
  if (task.status === 'queued' && actual) {
    const intentAt = now();
    return { status: 'dispatching', intentAt, receiptDeadline: intentAt + receiptMs };
  }
  if (task.status === 'dispatching' && now() >= task.receiptDeadline) {
    const e = new PipelineTimeout('queue', {id:task.id,limitMs:receiptMs,operation:'等待后台启动回执'});
    return {status:'needsAttention',reason:'dispatch_receipt_timeout',message:e.message,timeout:e.timeout};
  }
  if (task.status === 'running' && actual)
    return { status: 'needsAttention', reason: 'pipeline_returned_to_queue', pid: null };
}

// Hooks run outside the queue lock. The pipeline's launch entry point must
// enforce its own queued-state precondition against a concurrent manual stop.
export async function runManager(home, {
  inspect, launch, idleMs = 900000, pollMs = 500, receiptMs = 60000,
  now = Date.now, sleep = pause, signal, inspectMs = 5000, clock = pipelineClock
}) {
  if (typeof inspect !== 'function' || typeof launch !== 'function')
    throw new TypeError('Manager requires inspect and launch hooks');
  if (![idleMs, pollMs, receiptMs].every(ms => Number.isSafeInteger(ms) && ms >= 0) || pollMs === 0)
    throw new RangeError('Invalid manager timing');
  positiveTimeout(inspectMs,'inspectMs');
  if (signal?.aborted) return { status: 'aborted' };

  const owner = { pid: process.pid, host: localHost, generation: randomUUID() };
  const owns = state => state.owner?.generation === owner.generation;
  const elected = await transaction(home, state => {
    if (state.owner && ownerAlive(state.owner)) return;
    state.owner = owner;
    return true;
  });
  if (!elected) return { status: 'already-running' };

  const inspectStatus = id => waitForTransport(() => inspect(id), {
    clock, signal, deadline: clock.now() + inspectMs,
    timeout: () => new PipelineTimeout('connection', {id,limitMs:inspectMs,operation:'管理者查询运行状态'})
  });
  const launchPids = new Map();
  let idleSince;
  let snapshotBusySince;
  let released = false;
  try {
    while (!signal?.aborted) {
      // On Windows a tight poll loop can repeatedly open the old file while
      // enqueue is replacing it. Only lock the snapshot, never the hooks.
      let snapshot;
      try {
        snapshot = process.platform === 'win32'
          ? await withLock(statePath(home) + '.lock', () => readManager(home))
          : await readManager(home);
      } catch (error) {
        // withLock already waited. A busy snapshot gives no evidence of idle
        // or completion. Retry only the read, never a write or a launch.
        if (!(error instanceof LockBusyError)) throw error;
        // Bound retries even if Windows keeps denying access to the lock.
        snapshotBusySince ??= performance.now();
        if (performance.now() - snapshotBusySince >= 60000) throw error;
        continue;
      }
      snapshotBusySince = undefined;
      const { tasks } = snapshot;
      for (const task of tasks) {
        if (signal?.aborted) break;
        const actual = terminal(task) ? undefined : await observe(inspectStatus, task.id);
        if (signal?.aborted) break;
        const change = statusChange(task, actual, now, receiptMs);
        const launchPid = launchPids.get(task.id);
        if (!change && launchPid === undefined) continue;

        const next = { ...task, ...change };
        if (launchPid !== undefined) {
          next.launchPid = launchPid;
          launchPids.delete(task.id);
        }
        await transaction(home, state => {
          if (!owns(state)) throw Error('Manager generation changed');
          state.tasks[state.tasks.findIndex(row => row.id === task.id)] = next;
          return true;
        });
        Object.assign(task, next);
        if (change?.status === 'dispatching') {
          // From this point the attempt is irrevocable, even if launch throws,
          // the manager dies or a receipt never arrives. Only observe on recovery.
          void Promise.resolve().then(() => {
            if (!signal?.aborted) return launch(task.id);
          }).then(receipt => {
            if (validPid(receipt?.pid)) launchPids.set(task.id, receipt.pid);
          }).catch(() => {});
        }
      }
      if (signal?.aborted) break;

      if (tasks.some(active)) idleSince = undefined;
      else idleSince ??= now();
      const remaining = idleSince === undefined ? pollMs : idleMs - (now() - idleSince);
      if (remaining <= 0) {
        // Enqueue and ownership release share this lock. A host that enqueues
        // after release can elect its candidate even before this process exits.
        released = await transaction(home, state => {
          if (!owns(state)) throw Error('Manager generation changed');
          if (state.tasks.some(active)) return;
          state.owner = null;
          return true;
        });
        if (released) return { status: 'idle' };
        idleSince = undefined;
        continue;
      }
      try {
        await sleep(Math.min(pollMs, remaining), signal);
      } catch (error) {
        if (!signal?.aborted || error.name !== 'AbortError') throw error;
      }
    }
    return { status: 'aborted' };
  } finally {
    if (!released) await transaction(home, state => {
      if (!owns(state)) return;
      state.owner = null;
      return true;
    });
  }
}
