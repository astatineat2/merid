import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { deliverGoal } from '../../adapters/codex-goal-handoff.mjs';
import { makeHandoff } from '../../core/handoff-protocol.mjs';

const revision = 7;
const projectRoot = resolve('goal-adapter-fixture');
const sessionId = 'local-session';
const locator = { projectRoot, sessionId };
const ref = digit => digit.repeat(64);
const passing = [
  { id: 'test', outcome: 'passed', evidenceRef: ref('1') },
  { id: 'review', outcome: 'passed', evidenceRef: ref('2') }
];
const fact = {
  bindingId: 'binding', epoch: 1, projectRef: ref('a'), sessionRef: ref('b'), repoRef: ref('c'),
  worktreeRef: ref('d'), taskId: 'task-A', runId: 'run-A', requestId: 'request-A', generation: 1,
  treeHash: ref('e'), commit: ref('f'), goalRevision: revision, issuedAt: 100, expiresAt: 200,
  requirements: [], constraints: [], decisions: [], checks: passing
};
const packet = makeHandoff(fact);
const delivery = { ...locator, packet, decision: 'suggest_review' };
const secret = 'PRIVATE 原文 C:\\private\\project';
const progress = { summary: '  人工进度原样  ', nextStep: '  人工下一步原样  ' };
const current = (overrides = {}) => ({
  ...locator, revision, stage: 'execute', progress, history: [], ...overrides
});

function result(record, operation) {
  const updated = {
    ...record, revision: record.revision + 1, stage: operation.stage,
    progress: { summary: operation.summary, nextStep: operation.nextStep }
  };
  updated.history = [...record.history, {
    revision: updated.revision, type: 'set_stage',
    before: { stage: record.stage, progress: structuredClone(record.progress) },
    after: { stage: updated.stage, progress: structuredClone(updated.progress), verification: structuredClone(operation.verification) }
  }];
  return updated;
}

function fixture(initial = current()) {
  let record = structuredClone(initial);
  const calls = { read: [], update: [] };
  const ledger = {
    async readGoal(args) {
      calls.read.push(args);
      assert.deepEqual(args, locator);
      return { record: structuredClone(record) };
    },
    async updateGoal(args) {
      calls.update.push(structuredClone(args));
      const { expectedRevision, operation, ...scope } = args;
      assert.deepEqual(scope, locator);
      if (expectedRevision !== record.revision) throw Object.assign(Error(secret), { code: 'REVISION_CONFLICT' });
      record = result(record, operation);
      return { record: structuredClone(record) };
    }
  };
  return { ledger, calls, get: () => structuredClone(record), set: next => { record = next; } };
}

async function rejects(ledger, args, code = 'GOAL_HANDOFF_UNCONFIRMED') {
  await assert.rejects(deliverGoal(ledger, args), error => {
    assert.equal(error.code, code);
    assert.doesNotMatch(error.message, /PRIVATE|人工进度原样|goal-adapter-fixture/);
    assert.equal(error.cause, undefined);
    return true;
  });
}

test('写一次原生检查点，保留执行或验证阶段与人工进度，原历史已应用时只返回写入版本', async () => {
  for (const stage of ['execute', 'verify']) {
    const state = fixture(current({ stage }));
    assert.deepEqual(await deliverGoal(state.ledger, {
      ...delivery, projectRoot: projectRoot + '/./'
    }), { status: 'applied', revision: revision + 1 });
    const [{ expectedRevision, operation }] = state.calls.update;
    assert.equal(expectedRevision, revision);
    assert.deepEqual(Object.keys(operation).sort(), ['nextStep', 'stage', 'summary', 'type', 'verification']);
    assert.equal(operation.type, 'set_stage');
    assert.equal(operation.stage, stage);
    assert.equal(operation.summary, progress.summary);
    assert.equal(operation.nextStep, progress.nextStep);
    assert.match(operation.verification.summary, stage === 'execute' ? /交付阶段：执行/ : /交付阶段：验证/);
    assert.match(operation.verification.summary, /结果.*通过/);
    assert.match(operation.verification.summary, /仅本任务.*待复核/);
    assert.ok(operation.verification.summary.split('\n').includes('eventId=' + packet.eventId));
    assert.ok(operation.verification.summary.split('\n').includes('digest=' + packet.digest));
    assert.deepEqual(operation.verification.checks.map(row => row.outcome), ['passed', 'passed']);
    for (const [i, check] of operation.verification.checks.entries()) {
      assert.ok(check.evidence.includes(passing[i].evidenceRef));
      assert.ok(check.evidence.includes(packet.commit));
      assert.deepEqual(Object.keys(check).sort(), ['command', 'evidence', 'outcome']);
    }
    assert.equal(state.calls.read.length, 2, '成功也从持久历史独立回读');
    state.set({ ...state.get(), revision: revision + 3, stage: 'clarify', progress: { summary: '新的人工编辑', nextStep: '' } });
    assert.deepEqual(await deliverGoal(state.ledger, delivery), { status: 'already_applied', revision: revision + 1 });
    assert.equal(state.calls.update.length, 1);
  }
});

test('未跑、缺失、失败按证据显示，空进度仅写客观提示并保留原下一步', async () => {
  for (const [checks, expectedOutcome, label] of [
    [[passing[1]], 'not_run', /缺少测试证据/],
    [[{ ...passing[0], outcome: 'not_run' }, passing[1]], 'not_run', /测试未运行/],
    [[{ ...passing[0], outcome: 'failed' }, passing[1]], 'failed', /测试失败/]
  ]) {
    const state = fixture(current({ progress: { summary: '', nextStep: progress.nextStep } }));
    const partial = makeHandoff({ ...fact, checks });
    assert.deepEqual(await deliverGoal(state.ledger, { ...delivery, packet: partial, decision: 'insufficient' }),
      { status: 'applied', revision: revision + 1 });
    const [{ operation }] = state.calls.update;
    assert.match(operation.summary, /task-A/);
    assert.equal(operation.nextStep, progress.nextStep);
    assert.match(operation.verification.summary, label);
    assert.match(operation.verification.summary, /证据不足/);
    assert.equal(operation.verification.checks[0].outcome, expectedOutcome);
    assert.match(operation.verification.checks[0].evidence, /commit=/);
    if (checks.length === 1) assert.doesNotMatch(operation.verification.checks[0].evidence, /evidenceRef=/);
    else assert.ok(operation.verification.checks[0].evidence.includes(checks[0].evidenceRef));
  }
});

test('过期版本、非执行或验证阶段、归属错配均不写入', async () => {
  const stale = fixture(current({ revision: revision + 1 }));
  assert.deepEqual(await deliverGoal(stale.ledger, delivery), { status: 'stale' });
  assert.equal(stale.calls.update.length, 0);
  for (const stage of ['clarify', 'plan', 'complete', 'unexpected']) {
    const inactive = fixture(current({ stage }));
    assert.deepEqual(await deliverGoal(inactive.ledger, delivery), { status: 'inactive' });
    assert.equal(inactive.calls.update.length, 0);
  }
  for (const override of [{ projectRoot: resolve('foreign') }, { sessionId: 'foreign' }]) {
    const wrong = fixture(current(override));
    await rejects(wrong.ledger, delivery);
    assert.equal(wrong.calls.update.length, 0);
  }
});

test('拒绝矛盾决策和篡改包，读取前完成校验', async () => {
  const state = fixture();
  const accessor = { ...packet };
  Object.defineProperty(accessor, 'digest', { enumerable: true, get() { assert.fail(secret); } });
  for (const invalid of [
    { decision: 'insufficient' }, { decision: 'receipt_only' }, { projectRoot: 'relative' }, { sessionId: '../foreign' },
    { packet: { ...packet, eventId: ref('0') } }, { packet: { ...packet, digest: ref('0') } },
    { packet: { ...packet, version: 2 } }, { packet: { ...packet, raw: secret } },
    { packet: { ...packet, checks: passing.slice(1) } }, { packet: accessor },
    { packet: makeHandoff({ ...fact, checks: passing.slice(1) }) },
    { packet: makeHandoff({ ...fact, checks: [...passing, { id: 'other', outcome: 'failed', evidenceRef: ref('3') }] }) }
  ]) {
    await rejects(state.ledger, { ...delivery, ...invalid }, 'INVALID_GOAL_HANDOFF');
  }
  assert.deepEqual(state.calls, { read: [], update: [] });
});

test('并发调用同一版本只写一次，冲突方回读原写入版本', async () => {
  const state = fixture();
  const results = await Promise.all([deliverGoal(state.ledger, delivery), deliverGoal(state.ledger, delivery)]);
  assert.deepEqual(results, [
    { status: 'applied', revision: revision + 1 }, { status: 'already_applied', revision: revision + 1 }
  ]);
  assert.deepEqual(state.calls.update.map(row => row.expectedRevision), [revision, revision]);
  assert.equal(state.calls.read.length, 4);
  assert.equal(state.get().history.length, 1);
});

test('超时或丢失回执后只读一次，目标发生并发变化时既不重试也不回退', async () => {
  const lost = fixture();
  const update = lost.ledger.updateGoal;
  lost.ledger.updateGoal = async args => {
    await update(args);
    throw Object.assign(Error(secret), { code: 'ETIMEDOUT' });
  };
  assert.deepEqual(await deliverGoal(lost.ledger, delivery), { status: 'already_applied', revision: revision + 1 });
  assert.equal(lost.calls.update.length, 1);
  assert.equal(lost.calls.read.length, 2);

  const changed = fixture();
  let attempts = 0;
  changed.ledger.updateGoal = async ({ expectedRevision }) => {
    attempts++;
    assert.equal(expectedRevision, revision);
    changed.set(current({ revision: revision + 1, stage: 'clarify' }));
    throw Object.assign(Error(secret), { code: 'REVISION_CONFLICT' });
  };
  await rejects(changed.ledger, delivery);
  assert.equal(attempts, 1);
  assert.equal(changed.calls.read.length, 2);
  assert.equal(changed.get().stage, 'clarify');
  assert.deepEqual(await deliverGoal(changed.ledger, delivery), { status: 'stale' });
});

test('同号异文、移位历史及伪造 update 回执都无法确认', async () => {
  const state = fixture();
  await deliverGoal(state.ledger, delivery);
  const saved = state.get();
  const conflict = makeHandoff({ ...fact, commit: ref('0') });
  assert.equal(conflict.eventId, packet.eventId);
  await rejects(state.ledger, { ...delivery, packet: conflict });
  for (const edit of [
    entry => { entry.revision++; },
    entry => { entry.type = 'revise_goal'; },
    entry => { entry.after.stage = 'verify'; },
    entry => { entry.after.progress.nextStep = '伪造下一步'; },
    entry => { entry.after.verification.checks.pop(); },
    entry => { entry.after.verification.summary += '\n伪造内容'; },
    entry => { entry.after.verification.raw = secret; }
  ]) {
    const record = structuredClone(saved);
    edit(record.history[0]);
    state.set(record);
    await rejects(state.ledger, delivery);
  }
  assert.equal(state.calls.update.length, 1);
  const forged = fixture();
  forged.ledger.updateGoal = async () => ({ record: saved });
  await rejects(forged.ledger, delivery);
  assert.equal(forged.calls.read.length, 2);
});
