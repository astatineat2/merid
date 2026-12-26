import test from 'node:test';
import assert from 'node:assert/strict';
import {decideDispatch, targetKey} from '../../core/dispatch-target.mjs';

const ref = {
  projectKey: 'project-1',
  taskId: 'module-1',
  requestId: 'r1',
  version: 'v1',
  agent: 'codex',
  role: 'builder',
  threadId: null,
};

const idle = {
  threadId: null,
  lastTurnId: null,
  expectedTurnId: null,
  inputSource: 'none',
  busy: false,
};

test('target keys isolate agents and roles and encode field boundaries', () => {
  const keys = [
    ref,
    {...ref, agent: 'antigravity'},
    {...ref, role: 'reviewer'},
    {...ref, projectKey: 'a:b', taskId: 'c'},
    {...ref, projectKey: 'a', taskId: 'b:c'},
  ].map(targetKey);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(targetKey({...ref, version: 'v2', requestId: 'r2', threadId: 'thread-1'}), keys[0]);
  for (const field of ['projectKey', 'taskId', 'agent', 'role']) {
    for (const invalid of [undefined, null, '', ' ', 1]) {
      assert.throws(() => targetKey({...ref, [field]: invalid}), TypeError, field);
    }
  }
});

test('an idle, unchanged target can send only without a record or while queued', () => {
  assert.equal(decideDispatch(ref, null, idle), 'send');
  assert.equal(decideDispatch(ref, {...ref, status: 'queued'}, idle), 'send');
  const bound = {...ref, threadId: 'thread-1'};
  const unchanged = {...idle, threadId: bound.threadId, lastTurnId: 'turn-1', expectedTurnId: 'turn-1'};
  assert.equal(decideDispatch(bound, null, unchanged), 'send');
  assert.equal(decideDispatch(bound, {...bound, status: 'queued'}, unchanged), 'send');
  assert.equal(decideDispatch(ref, null, {...idle, busy: true}), 'pause');
  assert.equal(decideDispatch(ref, {...ref, status: 'queued'}, {...idle, busy: true}), 'pause');
});

test('a receipt binds a new target and only permits reconciliation or reuse', () => {
  const threadId = 'thread-1';
  for (const [status, action] of [['sending', 'reconcile'], ['submitted', 'reconcile'], ['answered', 'reuse']]) {
    const record = {...ref, threadId, status};
    for (const busy of [false, true]) {
      assert.equal(decideDispatch(ref, record, {...idle, threadId, busy}), action, status);
    }
    assert.equal(decideDispatch(ref, record, idle), 'pause', status);
    assert.equal(decideDispatch({...ref, threadId: 'different'}, record, {...idle, threadId}), 'pause', status);
  }
  assert.equal(decideDispatch(ref, {...ref, status: 'sending'}, idle), 'reconcile');
});

test('invalid identities, unknown statuses, and stopped records pause', () => {
  for (const field of ['projectKey', 'taskId', 'version', 'requestId', 'agent', 'role']) {
    assert.equal(decideDispatch({...ref, [field]: undefined}, null, idle), 'pause', field);
    assert.equal(decideDispatch(ref, {...ref, [field]: 'different', status: 'queued'}, idle), 'pause', field);
  }
  for (const status of [undefined, null, 'stopped', 'running']) {
    assert.equal(decideDispatch(ref, {...ref, status}, idle), 'pause');
  }
  assert.equal(decideDispatch(ref, undefined, idle), 'pause');
  assert.equal(decideDispatch({...ref, threadId: undefined}, null, idle), 'pause');
  assert.equal(decideDispatch(ref, {...ref, threadId: undefined, status: 'queued'}, idle), 'pause');
});

test('missing or conflicting snapshot evidence pauses every dispatch action', () => {
  for (const invalid of [
    undefined,
    {...idle, threadId: undefined},
    {...idle, threadId: 'unexpected'},
    {...idle, busy: undefined},
    {...idle, busy: 0},
    {...idle, inputSource: undefined},
    {...idle, inputSource: 'unknown'},
    {...idle, inputSource: 'user'},
    {...idle, lastTurnId: undefined, expectedTurnId: undefined},
    {...idle, lastTurnId: '', expectedTurnId: ''},
    {...idle, lastTurnId: 1, expectedTurnId: 1},
    {...idle, expectedTurnId: 'turn-1'},
    {...idle, lastTurnId: 'turn-2', expectedTurnId: 'turn-1'},
  ]) {
    for (const status of ['queued', 'sending', 'submitted', 'answered']) {
      assert.equal(decideDispatch(ref, {...ref, status}, invalid), 'pause', status);
    }
  }
});
