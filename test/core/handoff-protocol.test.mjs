import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { makeHandoff, receiveHandoff } from '../../core/handoff-protocol.mjs';

const ref = digit => digit.repeat(64);
const fact = {
  bindingId: 'binding-A', epoch: 2, projectRef: ref('a'), sessionRef: ref('b'),
  repoRef: ref('c'), worktreeRef: ref('d'), taskId: 'task-A', runId: 'run-A',
  requestId: 'request-A', generation: 3, treeHash: 'a'.repeat(40), commit: 'b'.repeat(40),
  goalRevision: 4, issuedAt: 100, expiresAt: 200,
  requirements: [ref('1'), ref('2')], constraints: [ref('3')], decisions: [ref('4')],
  checks: [
    { id: 'unit', outcome: 'passed', evidenceRef: ref('5') },
    { id: 'integration', outcome: 'passed', evidenceRef: ref('6') }
  ]
};

const local = (expected, changes) => ({
  expected, required: ['unit', 'integration'], revision: 4, stopped: false,
  enabled: true, authorized: true, now: 105, ...changes
});

function homeFor(t) {
  const home = mkdtempSync(join(tmpdir(), 'warp-handoff-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  return home;
}

async function rejectsReceive(home, packet, context, code) {
  await assert.rejects(async () => receiveHandoff(home, packet, context), { code });
}

test('版本、摘要和事件号固定，字段与集合顺序无关，输入不被改写', () => {
  const before = structuredClone(fact);
  const packet = makeHandoff(fact);
  const reordered = makeHandoff({
    ...Object.fromEntries(Object.entries(fact).reverse()),
    requirements: fact.requirements.toReversed(),
    checks: fact.checks.toReversed().map(check => Object.fromEntries(Object.entries(check).reverse()))
  });
  assert.equal(packet.version, 1);
  assert.match(packet.eventId, /^[a-f0-9]{64}$/);
  assert.match(packet.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(packet, reordered);
  assert.deepEqual(packet, JSON.parse(JSON.stringify(packet)));
  assert.deepEqual(fact, before);
  assert.notEqual(packet.checks, fact.checks);
});

test('事件号仅由绑定与执行身份确定，回执内容变化不能换号', () => {
  const packet = makeHandoff(fact);
  const changed = {
    ...fact, goalRevision: 10, issuedAt: 110, expiresAt: 220, requirements: [],
    constraints: [], decisions: [], checks: [], treeHash: ref('9'), commit: ref('8')
  };
  assert.equal(makeHandoff(changed).eventId, packet.eventId);
  assert.notEqual(makeHandoff(changed).digest, packet.digest);
  for (const [field, value] of Object.entries({
    bindingId: 'binding-B', epoch: 3, projectRef: ref('7'), sessionRef: ref('7'),
    repoRef: ref('7'), worktreeRef: ref('7'), taskId: 'task-B', runId: 'run-B',
    requestId: 'request-B', generation: 4
  })) {
    assert.notEqual(makeHandoff({ ...fact, [field]: value }).eventId, packet.eventId, field);
  }
});

test('拒绝原文、非法引用、超界数值、重复项及非 JSON 数据，错误不泄露输入', () => {
  const secret = 'RAW-SENTINEL 均不得外发';
  const accessor = { ...fact };
  Object.defineProperty(accessor, 'issuedAt', { get() { assert.fail(secret); }, enumerable: true });
  const arrayWithProperties = [...fact.checks];
  arrayWithProperties.raw = secret;
  const proxy = new Proxy(fact, { ownKeys() { assert.fail(secret); } });
  for (const invalid of [
    { ...fact, text: secret }, { ...fact, bindingId: 'binding-A\n' }, { ...fact, projectRef: ref('A') },
    { ...fact, treeHash: 'f'.repeat(41) }, { ...fact, commit: 'f'.repeat(39) },
    { ...fact, epoch: 0 }, { ...fact, generation: 1.1 }, { ...fact, goalRevision: Number.MAX_SAFE_INTEGER + 1 },
    { ...fact, issuedAt: NaN }, { ...fact, expiresAt: 100 }, { ...fact, issuedAt: '100' },
    { ...fact, requirements: [secret] }, { ...fact, constraints: [ref('1'), ref('1')] },
    { ...fact, decisions: null }, { ...fact, checks: new Array(1) },
    { ...fact, checks: arrayWithProperties }, { ...fact, checks: [...fact.checks, fact.checks[0]] },
    { ...fact, checks: [{ ...fact.checks[0], detail: secret }] },
    { ...fact, checks: [{ ...fact.checks[0], outcome: 'true' }] },
    { ...fact, checks: [{ ...fact.checks[0], evidenceRef: secret }] },
    { ...fact, [Symbol('extra')]: 1 }, Object.create(fact), accessor, proxy, null
  ]) {
    assert.throws(() => makeHandoff(invalid), error => {
      assert.equal(error.code, 'INVALID_HANDOFF');
      assert.ok(!error.message.includes(secret));
      return true;
    });
  }
  assert.doesNotThrow(() => makeHandoff({ ...fact, requirements: [], constraints: [], decisions: [], checks: [] }));
});

test('授权、归属、版本、摘要和首次有效期在第一次收件时校验', async t => {
  const home = homeFor(t);
  const packet = makeHandoff(fact);
  await rejectsReceive(home, packet, local(packet, { enabled: false }), 'HANDOFF_DISABLED');
  await rejectsReceive(home, packet, local(packet, { authorized: false }), 'HANDOFF_UNAUTHORIZED');
  assert.deepEqual(readdirSync(home), []);
  for (const changes of [
    { projectRef: ref('7') }, { sessionRef: ref('7') }, { repoRef: ref('7') }, { worktreeRef: ref('7') },
    { taskId: 'other-task' }, { requestId: 'other-request' }, { generation: 1 }, { epoch: 1 },
    { treeHash: ref('7') }, { commit: ref('7') }, { checks: [] }
  ]) {
    await rejectsReceive(home, packet, local(makeHandoff({ ...fact, ...changes })), 'HANDOFF_MISMATCH');
  }
  await rejectsReceive(home, packet, local({ ...packet, digest: ref('0') }), 'INVALID_HANDOFF');
  await rejectsReceive(home, { ...packet, digest: ref('0') }, local(packet), 'INVALID_HANDOFF');
  await rejectsReceive(home, { ...packet, version: 2 }, local(packet), 'INVALID_HANDOFF');
  await rejectsReceive(home, { ...packet, eventId: ref('0') }, local(packet), 'INVALID_HANDOFF');
  await rejectsReceive(home, { ...packet, checks: [] }, local(packet), 'INVALID_HANDOFF');
  await rejectsReceive(home, packet, local(packet, { now: 200 }), 'HANDOFF_EXPIRED');
  await rejectsReceive(home, packet, local(packet, { now: 99 }), 'HANDOFF_FUTURE');
  await rejectsReceive(home, packet, local(packet, { now: Infinity }), 'INVALID_HANDOFF');
  assert.equal((await receiveHandoff(home, packet, local(packet, { now: 100 }))).decision, 'suggest_review');
});

test('建议仅来自本地必测计划，停止优先于旧版本，失败或证据不足只收件', async t => {
  const home = homeFor(t);
  const fail = outcome => [{ id: 'other', outcome, evidenceRef: ref('7') }];
  const cases = [
    [{}, {}, 'suggest_review'],
    [{}, { required: [] }, 'insufficient'],
    [{}, { required: undefined }, 'insufficient'],
    [{ checks: fact.checks.slice(0, 1) }, {}, 'insufficient'],
    [{ checks: [fact.checks[0], { ...fact.checks[1], outcome: 'not_run' }] }, {}, 'insufficient'],
    [{ checks: [...fact.checks, ...fail('failed')] }, {}, 'insufficient'],
    [{ checks: [...fact.checks, ...fail('not_run')] }, {}, 'suggest_review'],
    [{}, { stopped: true, revision: 6 }, 'stopped_archive'],
    [{}, { revision: 6 }, 'stale_archive']
  ];
  for (const [index, [input, context, decision]] of cases.entries()) {
    const packet = makeHandoff({ ...fact, requestId: 'request-' + index, ...input });
    const received = await receiveHandoff(home, packet, local(packet, context));
    assert.equal(received.eventId, packet.eventId);
    assert.equal(received.digest, packet.digest);
    assert.equal(received.decision, decision);
    assert.equal(received.replayed, false);
  }
});

test('账本 I/O 失败时只返回固定错误，同一事件恢复后仍可首次收件', async t => {
  const home = homeFor(t);
  const blocked = join(home, 'handoff-protocol');
  writeFileSync(blocked, '模拟损坏的账本目录');
  const packet = makeHandoff(fact);
  await assert.rejects(async () => receiveHandoff(home, packet, local(packet)), error => {
    assert.equal(error.code, 'HANDOFF_STORAGE');
    assert.equal(error.message, '交接收件账本不可用');
    assert.equal(error.cause, undefined);
    return true;
  });
  rmSync(blocked);
  assert.equal((await receiveHandoff(home, packet, local(packet))).replayed, false);
});

const protocolUrl = new URL('../../core/handoff-protocol.mjs', import.meta.url).href;
const receiveInChild = "const {receiveHandoff}=await import(" + JSON.stringify(protocolUrl) + ");" +
  "process.send('ready'); process.once('message',async ({home,packet,context})=>{" +
  "const result=await receiveHandoff(home,packet,context);process.send(result,()=>process.disconnect());});";

test('并发首次收件只发出一次建议，重启后在当前授权下只返回旧回执', { timeout: 20000 }, async t => {
  const home = homeFor(t);
  const packet = makeHandoff(fact);
  const reordered = { ...packet, checks: packet.checks.toReversed(), requirements: packet.requirements.toReversed() };
  const children = Array.from({ length: 6 }, () => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', receiveInChild], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true
    });
    const exited = once(child, 'exit');
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    const message = () => Promise.race([
      once(child, 'message'), exited.then(([code, signal]) => assert.fail('子进程提前退出 ' + (code ?? signal)))
    ]);
    return { child, exited, message, ready: message() };
  });
  await Promise.all(children.map(async ({ ready }) => assert.equal((await ready)[0], 'ready')));
  const incoming = children.map(({ message }) => message());
  for (const { child } of children) child.send({ home, packet: reordered, context: local(packet) });
  const results = (await Promise.all(incoming)).map(([receipt]) => receipt);
  assert.deepEqual(await Promise.all(children.map(({ exited }) => exited)), Array(6).fill([0, null]));
  const fresh = results.filter(receipt => receipt.decision === 'suggest_review');
  assert.equal(fresh.length, 1);
  for (const replay of results.filter(receipt => receipt.replayed)) {
    assert.equal(replay.decision, 'receipt_only');
    assert.deepEqual(replay.receipt, fresh[0]);
  }
  assert.equal(results.filter(receipt => receipt.replayed).length, 5);

  const context = local(packet, { now: 300, stopped: true, revision: 6 });
  const query = "const {receiveHandoff}=await import(" + JSON.stringify(protocolUrl) + ");" +
    "const args=JSON.parse(process.argv[1]); console.log(JSON.stringify(await receiveHandoff(...args)));";
  const restarted = spawnSync(process.execPath, ['--input-type=module', '--eval', query, JSON.stringify([home, packet, context])],
    { encoding: 'utf8' });
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.deepEqual(JSON.parse(restarted.stdout), { ...fresh[0], decision: 'receipt_only', replayed: true, receipt: fresh[0] });
  await rejectsReceive(home, packet, { ...context, enabled: false }, 'HANDOFF_DISABLED');
  await rejectsReceive(home, packet, { ...context, authorized: false }, 'HANDOFF_UNAUTHORIZED');
  await rejectsReceive(home, packet, { ...context, expected: makeHandoff({ ...fact, projectRef: ref('8') }) }, 'HANDOFF_MISMATCH');

  const altered = makeHandoff({ ...fact, checks: [] });
  await rejectsReceive(home, altered, local(altered, { now: 300 }), 'HANDOFF_CONFLICT');
  const otherBinding = makeHandoff({ ...fact, bindingId: 'binding-other' });
  assert.equal((await receiveHandoff(home, otherBinding, local(otherBinding))).replayed, false);
  const otherHome = homeFor(t);
  assert.equal((await receiveHandoff(otherHome, packet, local(packet))).replayed, false);
});
