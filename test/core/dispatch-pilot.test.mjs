import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DispatchJournal} from '../../core/dispatch-journal.mjs';
import {decideDispatch, targetKey} from '../../core/dispatch-target.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'warp-dispatch-pilot-'));
  t.after(() => rm(directory, {recursive: true, force: true, maxRetries: 5}));

  let time = 100;
  const openJournal = () => new DispatchJournal(directory, {now: () => time, ttlMs: 100});
  const sessions = new Map();
  const receipts = new Map();
  const submissions = [];

  function submit(ref, message) {
    const key = targetKey(ref);
    if (!sessions.has(key)) {
      sessions.set(key, {
        threadId: 'thread-' + (sessions.size + 1),
        messages: [],
        lastTurnId: null,
        inputSource: 'none',
      });
    }
    const session = sessions.get(key);
    assert.equal(ref.threadId ?? session.threadId, session.threadId);
    const jobId = 'job-' + (submissions.length + 1);
    session.messages.push(message);
    session.lastTurnId = 'turn-' + jobId;

    const receipt = {...ref, threadId: session.threadId, jobId};
    submissions.push(receipt);
    receipts.set(ref.requestId, receipt);
    return receipt;
  }

  function host(owner) {
    const journal = openJournal();
    return async (ref, message, {loseAcknowledgement = false, expectedTurnId = null} = {}) => {
      const record = await journal.inspect(ref);
      const threadId = record?.threadId ?? ref.threadId;
      const session = threadId === null ? undefined : sessions.get(targetKey(ref));
      const snapshot = {
        threadId: session?.threadId ?? null,
        lastTurnId: session?.lastTurnId ?? null,
        expectedTurnId,
        inputSource: session?.inputSource ?? 'none',
        busy: false,
      };
      const action = decideDispatch(ref, record, snapshot);
      if (action === 'pause' || action === 'reuse') return action;

      let lease = await journal.claim(ref, owner);
      if (action === 'send') {
        lease = await journal.begin(lease);
        const receipt = submit(ref, message);
        if (loseAcknowledgement) return action;
        lease = await journal.ack(lease, receipt);
      } else if (lease.status === 'sending') {
        lease = await journal.ack(lease, receipts.get(ref.requestId));
      }
      await journal.finish(lease, {...receipts.get(ref.requestId), status: 'answered'});
      return action;
    };
  }

  return {host, sessions, submissions, openJournal, advance: () => { time += 100; }};
}

function target(projectKey, overrides = {}) {
  return {
    projectKey,
    taskId: 'module-1',
    requestId: 'request-1',
    version: 'v1',
    agent: 'antigravity',
    role: 'builder',
    threadId: null,
    ...overrides,
  };
}

async function assertSeparateSessions(pilot, left, right) {
  const dispatch = pilot.host('original-host');
  assert.equal(await dispatch(left, 'left message'), 'send');
  assert.equal(await dispatch(right, 'right message'), 'send');

  const journal = pilot.openJournal();
  const leftRecord = await journal.inspect(left);
  const rightRecord = await journal.inspect(right);
  assert.equal(leftRecord.status, 'answered');
  assert.equal(rightRecord.status, 'answered');
  assert.notEqual(leftRecord.threadId, rightRecord.threadId);
  assert.equal(pilot.sessions.size, 2);
  assert.equal(pilot.submissions.length, 2);

  for (const [ref, record, message] of [
    [left, leftRecord, 'left message'],
    [right, rightRecord, 'right message'],
  ]) {
    const session = pilot.sessions.get(targetKey(ref));
    assert.equal(session.threadId, record.threadId);
    assert.deepEqual(session.messages, [message]);
  }
}

test('different agents in the same project directory use isolated sessions', async t => {
  const pilot = await fixture(t);
  const ref = target('shared-project-directory');
  await assertSeparateSessions(pilot, ref, {...ref, agent: 'codex', requestId: 'request-2'});
});

test('builder and reviewer roles of the same agent use isolated sessions', async t => {
  const pilot = await fixture(t);
  const ref = target('shared-project-directory');
  await assertSeparateSessions(pilot, ref, {...ref, role: 'reviewer', requestId: 'request-2'});
});

test('a new host reconciles a lost acknowledgement without sending again', async t => {
  const pilot = await fixture(t);
  const ref = target('shared-project-directory');
  const original = pilot.host('original-host');
  assert.equal(await original(ref, 'original message', {loseAcknowledgement: true}), 'send');

  const journal = pilot.openJournal();
  assert.equal((await journal.inspect(ref)).status, 'sending');
  assert.equal((await journal.inspect(ref)).threadId, null);
  assert.equal(pilot.submissions.length, 1);
  const [receipt] = pilot.submissions;

  pilot.advance();
  const recovery = pilot.host('recovery-host');
  assert.equal(await recovery(ref, 'duplicate message'), 'reconcile');

  const recovered = await journal.inspect(ref);
  assert.equal(recovered.status, 'answered');
  assert.equal(recovered.generation, 2);
  assert.equal(recovered.owner, 'recovery-host');
  assert.equal(recovered.threadId, receipt.threadId);
  assert.equal(recovered.jobId, receipt.jobId);
  assert.equal(await recovery(ref, 'duplicate message', {expectedTurnId: 'turn-' + receipt.jobId}), 'reuse');
  assert.deepEqual(pilot.submissions, [receipt]);
  assert.deepEqual(pilot.sessions.get(targetKey(ref)).messages, ['original message']);
});

test('manual input of unknown origin blocks an append even when turn IDs still match', async t => {
  const pilot = await fixture(t);
  const ref = target('shared-project-directory');
  const dispatch = pilot.host('original-host');
  assert.equal(await dispatch(ref, 'original message'), 'send');

  const session = pilot.sessions.get(targetKey(ref));
  const expectedTurnId = session.lastTurnId;
  // The input is visible before the adapter can attribute it or report a new turn.
  session.messages.push('manual input');
  session.inputSource = 'unknown';

  const next = {...ref, requestId: 'request-2', threadId: session.threadId};
  assert.equal(await dispatch(next, 'append message', {expectedTurnId}), 'pause');
  assert.equal(await pilot.openJournal().inspect(next), null);
  assert.equal(pilot.submissions.length, 1);
  assert.deepEqual(session.messages, ['original message', 'manual input']);
});
