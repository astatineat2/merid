import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import test from 'node:test';
import {SubscriptionPools} from '../../core/subscription-pools.mjs';

function fixture(t, fakeClock = true) {
  const home = mkdtempSync(join(tmpdir(), 'warp-subscription-test-'));
  let pools = new SubscriptionPools(home);
  let now = 18_000;
  if (fakeClock) t.mock.method(Date, 'now', () => now);
  t.after(() => {
    pools.close();
    rmSync(home, {recursive: true, force: true, maxRetries: 10, retryDelay: 25});
  });
  return {
    home,
    get pools() {return pools;},
    tick(ms = 1) {now += ms; return now;},
    reopen() {
      pools.close();
      pools = new SubscriptionPools(home);
      return pools;
    },
  };
}

const identity = (overrides = {}) => ({
  provider: 'Example', account: 'Account-A', plan: 'Team', scope: 'workspace:Alpha',
  channels: ['codex', 'dsh'], ttlMs: 1_000, ...overrides,
});
const window = (name, value, overrides = {}) => ({
  name, unit: 'requests', direction: 'remaining', value, ...overrides,
});
const update = (pools, id, windows, overrides = {}) => pools.update(id, {
  source: 'manual', capturedAt: Date.now(), windows, ...overrides,
});
const claim = (pools, id, requestId, units, channel = 'codex') => pools.reserve({id, requestId, units, channel});
const denied = (result, reason) => assert.deepEqual(result, {ok: false, reason});
const quotaWindow = (pool, name) => pool.windows.find(window => window.name === name);

test('identity is stable, tuple fields do not collide, and channels are many-to-many', t => {
  const state = fixture(t);
  const {pools} = state;
  const original = pools.save(identity({account: 'Café-A', channels: ['desktop', 'dsh', 'desktop']}));
  assert.equal(original.status, 'unknown');
  assert.deepEqual(original.channels, ['desktop', 'dsh']);
  const shared = pools.save(identity({
    provider: ' Example ', plan: ' TEAM ', account: ' Cafe\u0301-A ', channels: ['dsh', 'gemini'],
  }));
  assert.equal(shared.id, original.id);
  assert.deepEqual(shared.channels, ['dsh', 'gemini']);
  const other = pools.save(identity({account: 'café-A', channels: ['dsh', 'claude']}));
  assert.notEqual(other.id, shared.id);
  assert.equal(pools.list().filter(pool => pool.channels.includes('dsh')).length, 2);
  assert.notEqual(
    pools.save(identity({account: 'a|b', plan: 'c'})).id,
    pools.save(identity({account: 'a', plan: 'b|c'})).id,
  );
  update(pools, shared.id, [window('weekly', 4)]);
  denied(claim(pools, shared.id, 'old-binding', {weekly: 1}, 'desktop'), 'channel_not_bound');
  assert.deepEqual(claim(pools, shared.id, 'shared', {weekly: 1}, 'gemini'), {ok: true});
  const restored = state.reopen().list().find(pool => pool.id === shared.id);
  assert.deepEqual(restored.channels, ['dsh', 'gemini']);
  assert.equal(restored.windows[0].available, 3);
});

test('every window needs a positive bound and one exhausted window blocks the pool', t => {
  const {pools} = fixture(t);
  const {id} = pools.save(identity());
  denied(claim(pools, id, 'unknown', {weekly: 1}), 'unknown_quota');
  const active = update(pools, id, [
    window('5h', 0.7, {unit: 'credits', direction: 'used', limit: 1}),
    window('weekly', 100, {resetAt: Date.now() + 400}),
  ]);
  assert.equal(active.status, 'available');
  assert.deepEqual(quotaWindow(active, '5h'), {
    name: '5h', unit: 'credits', direction: 'used', value: 0.7, limit: 1,
    resetAt: null, missing: false, remaining: 0.3, reserved: 0, available: 0.3, stale: false,
  });
  denied(claim(pools, id, 'missing', {'5h': 0.1}), 'invalid_units');
  denied(claim(pools, id, 'unexpected', {'5h': 0.1, weekly: 1, other: 1}), 'invalid_units');
  denied(claim(pools, id, 'zero', {'5h': 0.1, weekly: 0}), 'invalid_units');
  assert.deepEqual(claim(pools, id, 'first', {'5h': 0.1, weekly: 1}), {ok: true});
  assert.deepEqual(claim(pools, id, 'second', {'5h': 0.2, weekly: 1}, 'dsh'), {ok: true});
  const exhausted = pools.list()[0];
  assert.equal(exhausted.status, 'exhausted');
  assert.equal(quotaWindow(exhausted, '5h').reserved, 0.3);
  assert.equal(quotaWindow(exhausted, 'weekly').available, 98);
  denied(claim(pools, id, 'third', {'5h': 1e-12, weekly: 1}), 'insufficient_quota');
  assert.equal(pools.list()[0].holds.length, 2);
});

test('a failed query retains the sample, blocks reservations and needs a newer capture to recover', t => {
  const state = fixture(t);
  const {pools} = state;
  const {id} = pools.save(identity());
  const windows = [window('weekly', 10)];
  const initial = update(pools, id, windows, {source: 'builtin'});
  state.tick(4);
  const failed = pools.failed(id);
  assert.deepEqual([failed.status, failed.failed, failed.stale, failed.source], ['unknown', true, false, 'builtin']);
  assert.equal(failed.capturedAt, initial.capturedAt);
  assert.equal(failed.windows[0].remaining, 10);
  assert.equal(failed.windows[0].available, null);
  denied(claim(pools, id, 'failed', {weekly: 1}), 'query_failed');
  const replay = update(pools, id, windows, {source: 'builtin', capturedAt: initial.capturedAt});
  assert.equal(replay.failed, true);
  assert.throws(() => update(pools, id, [window('weekly', 14)], {capturedAt: initial.capturedAt}), /newer/);
  const delayed = update(pools, id, [window('weekly', 9)], {source: 'custom', capturedAt: failed.failedAt - 1});
  assert.equal(delayed.failed, true);
  assert.throws(() => update(pools, id, windows, {capturedAt: Date.now() + 1}), /future/);
  state.tick();
  const recovered = update(pools, id, [window('weekly', 8)], {source: 'custom'});
  assert.equal(recovered.status, 'available');
  assert.equal(recovered.failed, false);
  assert.equal(recovered.failedAt, failed.failedAt);
  assert.equal(state.reopen().list()[0].history.filter(event => event.kind === 'failed').length, 1);
});

test('TTL and window reset expire usable quota without presuming a refill', t => {
  const state = fixture(t);
  const {pools} = state;
  const {id} = pools.save(identity({ttlMs: 10}));
  update(pools, id, [window('daily', 50, {resetAt: Date.now() + 3}), window('weekly', 150)]);
  state.tick(3);
  let current = pools.list()[0];
  assert.equal(current.stale, true);
  assert.equal(current.status, 'unknown');
  assert.equal(quotaWindow(current, 'daily').stale, true);
  assert.equal(quotaWindow(current, 'weekly').stale, false);
  assert.equal(quotaWindow(current, 'weekly').available, null);
  denied(claim(pools, id, 'after-reset', {daily: 1, weekly: 1}), 'stale_snapshot');
  assert.equal(update(pools, id, [window('daily', 60), window('weekly', 140)]).status, 'available');
  state.tick(10);
  current = pools.list()[0];
  assert.equal(current.stale, true);
  assert.equal(current.windows[0].remaining, 60);
  denied(claim(pools, id, 'after-ttl', {daily: 1, weekly: 1}), 'stale_snapshot');
});

test('a clock rollback cannot revive a sample or clear a failed refresh', t => {
  const state = fixture(t);
  const {pools} = state;
  const {id} = pools.save(identity());
  update(pools, id, [window('weekly', 5)]);
  state.tick(-10);
  denied(claim(pools, id, 'clock-back', {weekly: 1}), 'stale_snapshot');
  assert.equal(pools.failed(id).failed, true);
  state.tick(10);
  denied(claim(pools, id, 'clock-restored', {weekly: 1}), 'query_failed');
});

test('incomplete snapshots keep omitted windows unknown until reported again', t => {
  const state = fixture(t);
  const {pools} = state;
  const {id} = pools.save(identity());
  assert.equal(update(pools, id, []).status, 'unknown');
  state.tick();
  const partial = update(pools, id, [window('weekly', 10), window('monthly', 4, {direction: 'used'})]);
  assert.equal(partial.status, 'unknown');
  assert.equal(quotaWindow(partial, 'monthly').remaining, null);
  state.tick();
  const missing = update(pools, id, [window('weekly', 11)]);
  assert.equal(quotaWindow(missing, 'monthly').missing, true);
  denied(claim(pools, id, 'incomplete', {weekly: 1, monthly: 1}), 'unknown_quota');
  state.tick();
  assert.equal(update(pools, id, [window('weekly', 11), window('monthly', 100)]).status, 'available');
});

test('finished holds survive older, same-time and partial captures and retire only after a complete refresh', t => {
  const state = fixture(t);
  const {pools} = state;
  const {id} = pools.save(identity());
  const other = pools.save(identity({scope: 'workspace:Beta'}));
  update(pools, id, [window('weekly', 10), window('monthly', 20)]);
  update(pools, other.id, [window('weekly', 10)]);
  assert.deepEqual(claim(pools, id, 'finished', {weekly: 3, monthly: 3}), {ok: true});
  assert.deepEqual(claim(pools, id, 'running', {weekly: 2, monthly: 2}), {ok: true});
  state.tick(2);
  const finish = pools.finish(id, 'finished');
  assert.deepEqual(finish, {ok: true, finishedAt: Date.now()});
  denied(pools.finish(other.id, 'finished'), 'request_not_found');
  assert.equal(quotaWindow(pools.list().find(pool => pool.id === id), 'weekly').reserved, 5);
  const old = update(pools, id, [window('weekly', 10), window('monthly', 20)], {capturedAt: Date.now() - 1});
  assert.equal(old.holds.length, 2);
  const same = update(pools, id, [window('weekly', 10), window('monthly', 20)]);
  assert.equal(same.holds.length, 2);
  state.tick();
  const incomplete = update(pools, id, [window('weekly', 7)]);
  assert.equal(incomplete.holds.length, 2);
  state.tick();
  const complete = update(pools, id, [window('weekly', 7), window('monthly', 17)]);
  assert.deepEqual(complete.holds.map(hold => hold.requestId), ['running']);
  assert.equal(quotaWindow(complete, 'weekly').available, 5);
  assert.deepEqual(complete.history.find(event => event.kind === 'reconcile').requestIds, ['finished']);
  const reopened = state.reopen();
  assert.deepEqual(reopened.finish(id, 'finished'), finish);
  denied(claim(reopened, other.id, 'finished', {weekly: 1}), 'duplicate_request');
});

test('new windows and changed units block while an active hold cannot be measured in them', t => {
  const state = fixture(t);
  const {pools} = state;
  const {id} = pools.save(identity());
  update(pools, id, [window('weekly', 10)]);
  assert.deepEqual(claim(pools, id, 'r1', {weekly: 2}), {ok: true});
  state.tick();
  const windows = [window('weekly', 100, {unit: 'credits'}), window('daily', 5)];
  const changed = update(pools, id, windows);
  assert.equal(changed.status, 'unknown');
  assert.equal(quotaWindow(changed, 'weekly').reserved, null);
  assert.equal(quotaWindow(changed, 'daily').reserved, null);
  denied(claim(pools, id, 'blocked', {weekly: 1, daily: 1}), 'unknown_quota');
  pools.finish(id, 'r1');
  state.tick();
  assert.equal(update(pools, id, windows).status, 'available');
});

test('only quota fields are persisted and credential-shaped inputs are rejected', t => {
  const {home, pools} = fixture(t);
  const secret = 'sk-fixture-secret-only';
  assert.throws(() => pools.save(identity({account: secret})), /opaque identifier/);
  assert.throws(() => pools.save(identity({channels: Array(1)})), /channels/);
  const {id} = pools.save(identity({credential: secret}));
  assert.throws(() => update(pools, id, [window('weekly', 1, {unit: secret})]), /opaque identifier/);
  assert.throws(() => update(pools, id, [window('weekly', 1), window('weekly', 2)]), /Duplicate/);
  update(pools, id, [window('weekly', 10, {credential: secret})], {credential: secret});
  assert.equal(readFileSync(join(home, 'subscription-pools.sqlite')).includes(secret), false);
});

const contender = String.raw`
  const [module, home, reservation] = process.argv.slice(1);
  const {SubscriptionPools} = await import(module);
  const pools = new SubscriptionPools(home);
  process.stdout.write('ready\n');
  for await (const _ of process.stdin) {
    try { console.log(JSON.stringify(pools.reserve(JSON.parse(reservation)))); }
    finally { pools.close(); }
    break;
  }
`;

async function concurrentlyReserve(home, requests) {
  const children = [];
  let ready = 0;
  const module = new URL('../../core/subscription-pools.mjs', import.meta.url).href;
  const results = requests.map(request => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--input-type=module', '-e', contender, module, home, JSON.stringify(request),
    ], {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
    children.push(child);
    let output;
    let errors = '';
    const lines = createInterface({input: child.stdout});
    lines.on('line', line => {
      if (line === 'ready') {
        if (++ready === requests.length) for (const peer of children) peer.stdin.end('start');
      } else {
        output = line;
      }
    });
    child.stderr.on('data', chunk => {errors += chunk;});
    child.stdin.on('error', reject);
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0 || !output) reject(new Error('Subscription contender failed: ' + errors));
      else {
        try {resolve(JSON.parse(output));}
        catch (error) {reject(error);}
      }
    });
  }));
  try {
    return await Promise.all(results);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

test('independent processes share window capacity and a global request claim', {timeout: 15_000}, async t => {
  const {home, pools} = fixture(t, false);
  const {id} = pools.save(identity({ttlMs: 60_000}));
  const other = pools.save(identity({scope: 'workspace:Other', ttlMs: 60_000}));
  update(pools, id, [window('weekly', 10)]);
  update(pools, other.id, [window('weekly', 10)]);
  const request = (id, requestId, amount, channel = 'codex') => ({id, requestId, units: {weekly: amount}, channel});
  let results = await concurrentlyReserve(home, [request(id, 'left', 6), request(id, 'right', 6, 'dsh')]);
  assert.equal(results.filter(result => result.ok).length, 1);
  denied(results.find(result => !result.ok), 'insufficient_quota');
  results = await concurrentlyReserve(home, [request(id, 'same', 2), request(other.id, 'same', 2)]);
  assert.equal(results.filter(result => result.ok).length, 1);
  denied(results.find(result => !result.ok), 'duplicate_request');
  assert.equal(pools.list().reduce((sum, pool) => sum + pool.windows[0].reserved, 0), 8);
});
