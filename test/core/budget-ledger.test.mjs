import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import {BudgetLedger} from '../../core/budget-ledger.mjs';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'warp-budget-test-'));
  let ledger = new BudgetLedger(home);
  t.after(() => {
    ledger.close();
    rmSync(home, {recursive: true, force: true, maxRetries: 10, retryDelay: 25});
  });
  return {
    home,
    get ledger() {return ledger;},
    reopen() {
      ledger.close();
      ledger = new BudgetLedger(home);
      return ledger;
    },
  };
}

const policy = (overrides = {}) => ({
  mode: 'strict', basis: 'cc_usd', limit: 1, models: {}, tasks: {}, flex: 0, ...overrides,
});
const request = (requestId, bound, overrides = {}) => ({
  project: 'demo', model: 'm', task: 't', requestId, bound, ...overrides,
});
const deny = (result, reason) => assert.deepEqual(result, {ok: false, reason});

test('legacy calls remain open, and a request ID can never authorize a second dispatch', t => {
  const state = fixture(t);
  const {ledger} = state;
  assert.equal(ledger.isEnabled('demo'), false);
  assert.equal(ledger.hasPolicies(), false);
  assert.equal(ledger.snapshot('demo').policy, null);
  assert.equal(ledger.reserve(request('legacy')).ok, true);
  assert.equal(ledger.reconcile({requestId: 'legacy', kind: 'release'}).ok, true);
  const reopened = state.reopen();
  deny(reopened.reserve(request('legacy', 0, {project: 'other'})), 'duplicate_request');
  assert.deepEqual(reopened.snapshot('other').history.map(event => [event.kind, event.reason]),
    [['denied', 'duplicate_request']]);
});

test('strict caps enforce exact fixed-point project, model and task balances', t => {
  const {ledger} = fixture(t);
  ledger.configure('demo', policy({limit: 0.6, models: {m: 0.3}, tasks: {t: 0.15}}));
  assert.equal(ledger.isEnabled('demo'), true);
  deny(ledger.reserve(request('unpriced', NaN)), 'unreliable_bound');
  deny(ledger.reserve(request('model-unknown', 0.1, {model: null})), 'model_unknown');
  assert.equal(ledger.reserve(request('r1', 0.1)).ok, true);
  deny(ledger.reserve(request('unallocated-model', 0.31, {model: 'other', task: 'other'})), 'model_limit');
  deny(ledger.reserve(request('over-task', 0.1)), 'task_limit');
  assert.equal(ledger.reserve(request('r2', 0.2, {task: 'other'})).ok, true);
  deny(ledger.reserve(request('over-model', 1e-12, {task: 'other'})), 'model_limit');
  assert.equal(ledger.reserve(request('r3', 0.3, {model: 'other', task: 'other'})).ok, true);
  deny(ledger.reserve(request('at-project-limit', 0)), 'project_limit');
  const snapshot = ledger.snapshot('demo');
  assert.equal(snapshot.reserved, 0.6);
  assert.equal(snapshot.remaining, 0);
  assert.equal(snapshot.models.m.remaining, 0);
  assert.equal(snapshot.tasks.t.remaining, 0.05);
  assert.equal(snapshot.history.filter(event => event.kind === 'denied').length, 6);
});

test('estimate partially covers its reservation and one actual replaces both', t => {
  const state = fixture(t);
  const {ledger} = state;
  ledger.configure('demo', policy({basis: 'provider'}));
  assert.equal(ledger.hasPolicies(), true);
  deny(ledger.reserve(request('r1', 0.75, {basis: 'cc_usd'})), 'basis_mismatch');
  assert.equal(ledger.reserve(request('r1', 0.75, {basis: 'provider'})).ok, true);
  const usage = {source: 'test estimator', input: 30, output: 10, cache: 5, multiplier: 2,
    priceVersion: 'fixture', at: '2026-01-01T12:00:00Z'};
  assert.equal(ledger.reconcile({requestId: 'r1', kind: 'estimate', amount: 0.2, usage}).ok, true);
  let snapshot = ledger.snapshot('demo');
  assert.deepEqual([snapshot.settled, snapshot.estimated, snapshot.reserved, snapshot.available], [0, 0.2, 0.55, 0.25]);
  deny(ledger.reconcile({requestId: 'r1', kind: 'actual', amount: 0.3, usage: {basis: 'cny'}}), 'basis_mismatch');
  assert.deepEqual(snapshot.history.find(event => event.kind === 'estimate').usage, usage);
  assert.equal(ledger.reconcile({requestId: 'r1', kind: 'release'}).ok, true);
  snapshot = ledger.snapshot('demo');
  assert.deepEqual([snapshot.estimated, snapshot.reserved, snapshot.available], [0.2, 0, 0.8]);
  assert.equal(ledger.reconcile({requestId: 'r1', kind: 'actual', amount: 0.3, billId: 'invoice-line'}).ok, true);
  const reopened = state.reopen();
  assert.equal(reopened.reserve(request('r2', 0.5, {project: 'other'})).ok, true);
  deny(reopened.reconcile({requestId: 'r2', kind: 'actual', amount: 0.3, billId: 'invoice-line'}), 'duplicate_bill');
  deny(reopened.reconcile({requestId: 'r1', kind: 'actual', amount: 0.3, billId: 'invoice-line'}), 'duplicate_bill');
  deny(reopened.reconcile({requestId: 'r1', kind: 'estimate', amount: 0.7}), 'already_actual');
  snapshot = reopened.snapshot('demo');
  assert.deepEqual([snapshot.settled, snapshot.estimated, snapshot.reserved, snapshot.available], [0.3, 0, 0, 0.7]);
  assert.equal(snapshot.requests[0].billId, 'invoice-line');
  assert.equal(snapshot.requests[0].basis, 'provider');
});

test('an actual can acquire a later bill ID without adding a second charge', t => {
  const {ledger} = fixture(t);
  ledger.configure('demo', policy());
  assert.equal(ledger.reserve(request('r1', 0.5)).ok, true);
  assert.equal(ledger.reserve(request('r2', 0.5)).ok, true);
  assert.equal(ledger.reconcile({requestId: 'r1', kind: 'actual', amount: 0.05}).ok, true);
  assert.equal(ledger.reconcile({requestId: 'r1', kind: 'actual', amount: 0.05, billId: 'posted'}).ok, true);
  deny(ledger.reconcile({requestId: 'r2', kind: 'actual', amount: 0.05, billId: 'posted'}), 'duplicate_bill');
  const snapshot = ledger.snapshot('demo');
  assert.equal(snapshot.settled, 0.05);
  assert.equal(snapshot.requests[0].billId, 'posted');
});

test('unknown charges retain a bound, and unbounded charges remain blocking until actual', t => {
  const {ledger} = fixture(t);
  assert.equal(ledger.reserve(request('legacy')).ok, true);
  ledger.configure('demo', policy());
  assert.equal(ledger.reconcile({requestId: 'legacy', kind: 'unknown'}).ok, true);
  assert.equal(ledger.reconcile({requestId: 'legacy', kind: 'release'}).ok, true);
  assert.equal(ledger.snapshot('demo').available, null);
  deny(ledger.reserve(request('blocked', 0.1)), 'project_unbounded');
  assert.equal(ledger.reconcile({requestId: 'legacy', kind: 'actual', amount: 0.1}).ok, true);
  assert.equal(ledger.reserve(request('bounded', 0.4)).ok, true);
  assert.equal(ledger.reconcile({requestId: 'bounded', kind: 'unknown'}).ok, true);
  assert.equal(ledger.reconcile({requestId: 'bounded', kind: 'release'}).ok, true);
  let snapshot = ledger.snapshot('demo');
  assert.deepEqual([snapshot.unknownCount, snapshot.unboundedCount, snapshot.available], [1, 0, 0.5]);
  assert.equal(ledger.reconcile({requestId: 'bounded', kind: 'estimate', amount: 0.41}).ok, true);
  assert.equal(ledger.reconcile({requestId: 'bounded', kind: 'estimate', amount: 0.35}).ok, true);
  deny(ledger.reserve(request('blocked-again', 0.1)), 'project_unbounded');
  assert.equal(ledger.reconcile({requestId: 'bounded', kind: 'actual', amount: 1.1}).ok, true);
  snapshot = ledger.snapshot('demo');
  assert.deepEqual([snapshot.unknownCount, snapshot.unboundedCount, snapshot.remaining, snapshot.available], [0, 0, -0.2, 0]);
  deny(ledger.reserve(request('overdue', 0.1)), 'project_limit');
});

test('elastic allocation charges overlapping caps once and never borrows ordinary funds from other models', t => {
  const {ledger} = fixture(t);
  ledger.configure('demo', policy({
    mode: 'elastic', limit: 2, models: {m: 0.5, n: 1.5}, tasks: {t: 0.5, u: 0.25}, flex: 0.3,
  }));
  assert.equal(ledger.reserve(request('ordinary', 0.5)).ok, true);
  deny(ledger.reserve(request('reason', 0.1)), 'flex_reason_required');
  deny(ledger.reserve(request('unallocated-model', 0.1, {model: 'other', task: 'other'})), 'flex_reason_required');
  const approval = ledger.reserve(request('overlap', 0.2, {reason: 'one overage across both caps'}));
  assert.deepEqual([approval.ok, approval.flexUsed, approval.flexRemaining], [true, 0.2, 0.1]);
  assert.equal(ledger.reserve(request('other-model', 0.25, {model: 'n', task: 'u'})).ok, true);
  deny(ledger.reserve(request('disjoint', 0.2, {model: 'n', task: 'u', reason: 'test task cap'})), 'flex_limit');
  assert.equal(ledger.reserve(request('fill-flex', 0.1, {model: 'n', task: 'u', reason: 'last flex'})).ok, true);
  deny(ledger.reserve(request('used-pool', 0.1, {task: 'other', reason: 'flex exhausted'})), 'flex_limit');
  const snapshot = ledger.snapshot('demo');
  assert.deepEqual(snapshot.flex, {limit: 0.3, used: 0.3, remaining: 0});
  assert.equal(snapshot.limit, 2.3);
  assert.equal(snapshot.history.find(event => event.requestId === 'overlap').reason, 'one overage across both caps');
  assert.equal(ledger.reconcile({requestId: 'overlap', kind: 'release'}).ok, true);
  assert.equal(ledger.snapshot('demo').flex.remaining, 0.2);
});

test('shared and observe support their intended modes within the original authorization', t => {
  const {ledger} = fixture(t);
  ledger.configure('demo', policy({mode: 'shared', models: {m: 0.1}, tasks: {t: 0.1}}));
  assert.equal(ledger.reserve(request('shared', 0.4)).ok, true);
  ledger.configure('demo', policy({mode: 'observe', limit: 0.7}));
  assert.equal(ledger.reserve(request('observe', 0.3)).ok, true);
  deny(ledger.reserve(request('over-authorized', 0.1)), 'project_limit');
  assert.equal(ledger.snapshot('demo').policy.mode, 'observe');
  assert.equal(ledger.snapshot('demo').authorization.mode, 'shared');

  ledger.configure('locked', policy({basis: 'cny', models: {m: 0.1}}));
  for (const mode of ['shared', 'elastic', 'observe']) {
    ledger.configure('locked', policy({basis: 'cny', mode, limit: 200, flex: 30}));
    deny(ledger.reserve(request('locked-' + mode, 0.2, {project: 'locked', reason: 'switch'})), 'model_limit');
    assert.equal(ledger.snapshot('locked').limit, 1);
  }
  assert.throws(() => ledger.configure('locked', policy({basis: 'provider'})), /basis/);
  assert.equal(ledger.snapshot('locked').basis, 'cny');
});

test('global cap also guards unconfigured projects and survives omission or increase', t => {
  const {ledger} = fixture(t);
  ledger.configure('demo', policy({limit: 5, globalLimit: 1}));
  assert.equal(ledger.isEnabled('another'), true);
  assert.equal(ledger.reserve(request('a', 0.6)).ok, true);
  assert.equal(ledger.reserve(request('b', 0.4, {project: 'another'})).ok, true);
  deny(ledger.reserve(request('c', 0.1, {project: 'third'})), 'global_limit');
  ledger.configure('demo', policy({mode: 'observe', limit: 50}));
  ledger.configure('another', policy({limit: 30, globalLimit: 30}));
  assert.equal(ledger.snapshot('another').global.limit, 1);
  assert.equal(ledger.snapshot('third').available, 0);
  ledger.configure('foreign', policy({basis: 'cny'}));
  deny(ledger.reserve(request('currency', 0.1, {project: 'foreign'})), 'global_basis_mismatch');
  assert.equal(ledger.snapshot('foreign').available, null);
  assert.throws(() => ledger.configure('foreign', policy({basis: 'cny', globalLimit: 1})), /one control basis/);
  assert.equal(ledger.snapshot('foreign').policy.globalLimit, undefined);
});

test('global scope detects legacy unbounded costs and incomparable historical liabilities', t => {
  const {ledger} = fixture(t);
  ledger.configure('foreign', policy({basis: 'cny'}));
  assert.equal(ledger.reserve(request('foreign-hold', 0.2, {project: 'foreign'})).ok, true);
  assert.equal(ledger.reserve(request('legacy-open', undefined, {project: 'legacy'})).ok, true);
  ledger.configure('demo', policy({globalLimit: 1}));
  deny(ledger.reserve(request('mixed', 0.5)), 'global_basis_mismatch');
  assert.equal(ledger.snapshot('demo').global.incomparableCount, 1);
  ledger.reconcile({requestId: 'foreign-hold', kind: 'release'});
  deny(ledger.reserve(request('unbounded', 0.5)), 'global_unbounded');
  ledger.reconcile({requestId: 'legacy-open', kind: 'actual', amount: 0.25});
  assert.equal(ledger.reserve(request('safe', 0.75)).ok, true);
  assert.equal(ledger.snapshot('demo').global.available, 0);
});

const contender = String.raw`
  const {parentPort, workerData} = require('node:worker_threads');
  (async () => {
    const {BudgetLedger} = await import(workerData.module);
    const ledger = new BudgetLedger(workerData.home);
    parentPort.once('message', () => {
      try { parentPort.postMessage(ledger.reserve(workerData.request)); }
      finally { ledger.close(); }
    });
    parentPort.postMessage('ready');
  })();
`;

async function concurrentlyReserve(home, requests) {
  let ready = 0;
  const workers = [];
  const results = requests.map(request => new Promise((resolve, reject) => {
    const worker = new Worker(contender, {
      eval: true, workerData: {home, request, module: new URL('../../core/budget-ledger.mjs', import.meta.url).href},
    });
    workers.push(worker);
    let result;
    worker.on('message', message => {
      if (message === 'ready') {
        if (++ready === requests.length) for (const peer of workers) peer.postMessage('start');
      } else {
        result = message;
      }
    });
    worker.on('error', reject);
    worker.on('exit', code => {
      if (code === 0 && result) resolve(result);
      else reject(new Error('Budget contender exited without a reservation result'));
    });
  }));
  try {
    return await Promise.all(results);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

test('independent SQLite connections serialize global caps and duplicate dispatch claims', async t => {
  const {home, ledger} = fixture(t);
  ledger.configure('demo', policy({globalLimit: 1}));
  const results = await concurrentlyReserve(home, [request('left', 0.6), request('right', 0.6, {project: 'right'})]);
  assert.equal(results.filter(result => result.ok).length, 1);
  deny(results.find(result => !result.ok), 'global_limit');
  const duplicates = await concurrentlyReserve(home, [
    request('same', 0.1), request('same', 0.1, {project: 'right'}),
  ]);
  assert.equal(duplicates.filter(result => result.ok).length, 1);
  deny(duplicates.find(result => !result.ok), 'duplicate_request');
  assert.equal(ledger.snapshot('demo').global.reserved, 0.7);
});

test('only a separate explicit reauthorization can extend a hard cap, including global',t=>{
  const {ledger}=fixture(t);
  const plan=limit=>policy({mode:'observe',models:{m:0.1},limit,globalLimit:limit});
  ledger.configure('demo',plan(1));
  assert.equal(ledger.reserve(request('initial',0.5)).ok,true);
  assert.ok(ledger.snapshot('demo').history.some(h=>h.kind==='warning'&&h.reason==='model_limit'));
  ledger.configure('demo',plan(2));
  deny(ledger.reserve(request('before',1)),'global_limit');
  ledger.configure('demo',plan(2),{reauthorize:true});
  assert.equal(ledger.reserve(request('after',1)).ok,true);
  assert.equal(ledger.snapshot('demo').available,0.5);
});
