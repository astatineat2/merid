import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { readNotices, recordNotice, updateNotices } from '../../core/workflow-notices.mjs';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'workflow-notices-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return home;
}

const input = {
  projectKey: '../Project', runId: 'run', nodeId: null, kind: 'blocked',
  message: 'waiting', eventId: 'event',
};

test('records logs, pushes stages and important events with distinct priorities', async t => {
  const home = await fixture(t);
  const pushed = [];
  const push = async item => {
    const snapshot = await readNotices(home, input.projectKey);
    assert.equal(snapshot.items[0].id, item.id);
    pushed.push(item);
  };
  for (const kind of ['log', 'stage', 'blocked', 'budget', 'decision', 'completed']) {
    const result = await recordNotice(home, { ...input, kind, eventId: kind }, push);
    assert.equal(result.pushStatus, kind === 'log' ? 'log' : 'sent');
  }
  assert.deepEqual(pushed.map(item => item.priority), ['stage', ...Array(4).fill('important')]);
  const { items, unread, muted } = await readNotices(home, input.projectKey);
  assert.equal(unread, 5);
  assert.equal(muted, false);
  assert.deepEqual(items.map(item => item.kind), ['completed', 'decision', 'budget', 'blocked', 'stage', 'log']);
  assert.ok(items.every((item, index) =>
    Number.isSafeInteger(item.at) && (index === 0 || item.at <= items[index - 1].at)));
  assert.deepEqual(Object.keys(items[0]).sort(),
    ['id', 'runId', 'nodeId', 'kind', 'message', 'at', 'read', 'count'].sort());
});

test('deduplicates concurrent writes and merges repeats across process restarts', async t => {
  const home = await fixture(t);
  let deliveries = 0;
  const push = () => { deliveries++; };
  const results = await Promise.all(Array.from({ length: 8 }, () => recordNotice(home, input, push)));
  assert.equal(deliveries, 1);
  const id = results[0].item.id;
  assert.ok(results.every(result => result.item.id === id && result.item.count === 1));

  const moduleUrl = new URL('../../core/workflow-notices.mjs', import.meta.url).href;
  const script = `import { recordNotice } from ${JSON.stringify(moduleUrl)};
    const input = JSON.parse(process.argv[2]);
    const duplicate = await recordNotice(process.argv[1], input);
    const repeat = await recordNotice(process.argv[1], { ...input, eventId: 'repeat' });
    console.log(JSON.stringify([duplicate.pushStatus, repeat.pushStatus]));`;
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', script, home, JSON.stringify(input)], { windowsHide: true });
  assert.deepEqual(JSON.parse(stdout), ['duplicate', 'merged']);
  const snapshot = await readNotices(home, input.projectKey);
  assert.equal(snapshot.unread, 1);
  assert.equal(snapshot.items[0].id, id);
  assert.equal(snapshot.items[0].count, 2);
});

test('merges only matching run, node, kind and message, and reopens a read entry', async t => {
  const home = await fixture(t);
  const { item } = await recordNotice(home, input);
  await updateNotices(home, input.projectKey, { readIds: [item.id] });
  for (const variant of [
    { runId: 'other' }, { nodeId: 'node' }, { kind: 'decision' }, { message: 'different' },
  ]) {
    await recordNotice(home, { ...input, ...variant, eventId: JSON.stringify(variant) });
  }
  const repeat = await recordNotice(home, { ...input, eventId: 'repeat' });
  assert.equal(repeat.item.id, item.id);
  assert.equal(repeat.item.count, 2);
  assert.equal(repeat.item.read, false);
  assert.equal((await readNotices(home, input.projectKey)).unread, 5);
});

test('persists mute and unread state, preserves project isolation and reports delivery failures', async t => {
  const home = await fixture(t);
  const empty = { items: [], unread: 0, muted: false };
  assert.deepEqual(await readNotices(home, input.projectKey), empty);
  await updateNotices(home, input.projectKey, { muted: true });
  const muted = await recordNotice(home, input, () => assert.fail('muted push'));
  assert.equal(muted.pushStatus, 'muted');
  const otherProject = '../project';
  assert.deepEqual(await readNotices(home, otherProject), empty);
  const unavailable = await recordNotice(home, { ...input, projectKey: otherProject });
  assert.equal(unavailable.pushStatus, 'unavailable');
  const updated = await updateNotices(home, input.projectKey, {
    readIds: [unavailable.item.id, muted.item.id], muted: false,
  });
  assert.deepEqual(updated, { items: [{ ...muted.item, read: true }], unread: 0, muted: false });
  assert.equal((await readNotices(home, otherProject)).unread, 1);
  const failed = await recordNotice(home, { ...input, kind: 'decision', eventId: 'fail' }, async () => {
    throw new Error('offline');
  });
  assert.equal(failed.pushStatus, 'failed');
  const rejected = await recordNotice(home, { ...input, kind: 'budget', eventId: 'reject' }, () => false);
  assert.equal(rejected.pushStatus, 'unavailable');
  assert.equal((await readNotices(home, input.projectKey)).unread, 2);
});

test('redacts before storage, delivery and truncation and bounds log history', async t => {
  const home = await fixture(t);
  const credential = 'sk-sensitive-credential';
  const message = credential + 'x'.repeat(3000) + ' ' + 'a'.repeat(3000);
  const { item, pushStatus } = await recordNotice(home, { ...input, message }, delivered => {
    assert.equal(delivered.message.length, 2048);
    assert.ok(delivered.message.startsWith('[REDACTED] '));
  });
  assert.equal(pushStatus, 'sent');
  for (let i = 0; i < 105; i++) {
    await recordNotice(home, { ...input, kind: 'log', message: String(i), eventId: 'log-' + i });
  }
  const { items, unread } = await readNotices(home, input.projectKey);
  assert.equal(items.length, 101);
  assert.equal(unread, 1);
  assert.equal(items[0].message, '104');
  assert.equal(items.at(-1).id, item.id);
  const evicted = await recordNotice(home, { ...input, kind: 'log', eventId: 'log-0' });
  assert.deepEqual(evicted, { item: null, pushStatus: 'duplicate' });
  const dir = join(home, 'workflow-notices');
  const files = await readdir(dir);
  assert.equal(files.length, 1);
  const raw = await readFile(join(dir, files[0]), 'utf8');
  assert.ok(!raw.includes(credential));
});

test('validates input before storage', async t => {
  const home = await fixture(t);
  for (const invalid of [
    { projectKey: '' }, { runId: 1 }, { nodeId: undefined }, { kind: 'warning' },
    { message: {} }, { eventId: '' },
  ]) {
    await assert.rejects(recordNotice(home, { ...input, ...invalid }), TypeError);
  }
  await assert.rejects(updateNotices(home, input.projectKey, { muted: 'true' }), TypeError);
  await assert.rejects(updateNotices(home, input.projectKey, { readIds: 'id' }), TypeError);
  assert.deepEqual(await readdir(home), []);
});
