import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizePerformance } from '../../core/model-performance.mjs';

const dimension = { taskType: 'coding', difficulty: 'medium', channel: 'codex', model: 'GPT-6.2', effort: 'high' };
const row = (id, changes = {}) => ({ ...dimension, id, ...changes });
const usd = (id, kind, amount) => ({ id, kind, amount, unit: 'usd_micro' });
const subscription = (id, unit, amount) => ({ id, kind: 'subscription', amount, unit });
const group = (rows, options) => summarizePerformance(rows, options).groups[0];

test('按逻辑任务计算首次通过率，拒绝和超时进入分母，未知返工不当零', () => {
  const rows = [
    row('a', { outcome: 'accepted', reworkCount: 0, manualIntervention: false, durationMs: 12 }),
    row('b', { outcome: 'accepted', reworkCount: 2, manualIntervention: true, durationMs: 0 }),
    row('c', { outcome: 'accepted' }),
    row('d', { outcome: 'rejected', reworkCount: 1 }),
    row('e', { outcome: 'timeout', manualIntervention: true }),
    row('f', { outcome: 'answered', reworkCount: 0, manualIntervention: false }),
    row('g')
  ];
  const summary = group(rows);
  assert.deepEqual({
    samples: summary.samples, accepted: summary.accepted, rejected: summary.rejected,
    timeouts: summary.timeouts, unverified: summary.unverified, firstPasses: summary.firstPasses,
    firstPassDenominator: summary.firstPassDenominator, firstPassRate: summary.firstPassRate,
    insufficientSamples: summary.insufficientSamples
  }, {
    samples: 7, accepted: 3, rejected: 1, timeouts: 1, unverified: 2, firstPasses: 1,
    firstPassDenominator: 4, firstPassRate: 0.25, insufficientSamples: true
  });
  assert.deepEqual(summary.rework, { total: 3, knownSamples: 4, overflow: false });
  assert.deepEqual(summary.manualIntervention, { tasks: 2, knownSamples: 4 });
  assert.deepEqual(summary.durationMs, { total: 12, knownSamples: 2, overflow: false });
  assert.equal(group(rows, { minSamples: 4 }).insufficientSamples, false);
  const unknown = group([row('only-unknown')]);
  assert.equal(unknown.firstPassRate, null);
  assert.deepEqual(unknown.manualIntervention, { tasks: null, knownSamples: 0 });
  assert.deepEqual(group([row('manual-known', { manualIntervention: false })]).manualIntervention, { tasks: 0, knownSamples: 1 });
  assert.equal(group([row('only-timeout', { outcome: 'timeout' })]).firstPassRate, 0);
});

test('五个维度分别分组，保留未知维度，组顺序和结果与输入顺序无关', () => {
  const rows = [
    row('known'),
    row('missing', { model: null }),
    row('also-missing', { model: '' }),
    row('effort', { effort: 'low' }),
    row('task', { taskType: 'research' }),
    row('difficulty', { difficulty: 'hard' }),
    row('channel', { channel: 'claude' }),
    { id: 'unknown' }
  ];
  const actual = summarizePerformance(rows);
  assert.deepEqual(actual, summarizePerformance(rows.toReversed()));
  assert.equal(actual.groups.length, 7);
  assert.equal(actual.groups.find(g => g.channel === 'codex' && g.model === null).samples, 2);
  assert.ok(actual.groups.some(g => Object.keys(dimension).every(field => g[field] === null)));
  assert.ok(actual.groups.some(g => g.model === 'GPT-6.2' && g.effort === 'low'));
});

test('完全相同任务折叠，冲突任务的所有变体剔除，未核实结论的原值参与冲突识别', () => {
  const charge = usd('internal-request', 'actual', 20);
  const estimate = usd('internal-request', 'estimate', 20);
  const primary = row('internal-task', { outcome: 'accepted', reworkCount: 0, charges: [charge, estimate, charge] });
  const replay = row('internal-task', { reworkCount: 0, charges: [estimate, charge], outcome: 'accepted' });
  const rows = [
    primary, replay, row('conflict', { outcome: 'answered' }), row('conflict', { outcome: 'running' }),
    row('conflict', { outcome: 'answered' })
  ];
  const actual = summarizePerformance(rows);
  assert.deepEqual(actual, summarizePerformance(rows.toReversed()));
  assert.equal(actual.groups[0].samples, 1);
  assert.equal(actual.groups[0].firstPasses, 1);
  assert.equal(actual.groups[0].charges.actual.amount, 20);
  assert.equal(actual.duplicateRows, 2);
  assert.equal(actual.conflictedTasks, 1);
  assert.equal(actual.conflictedTaskRows, 3);
  assert.doesNotMatch(JSON.stringify(actual), /internal-task|internal-request|answered|running/);
});

test('按请求去重，实际覆盖同请求估算，订阅单位分别统计，区分零金额与未结算', () => {
  const actual = group([
    row('a', { charges: [
      usd('mixed', 'actual', 0), usd('mixed', 'actual', 0), usd('mixed', 'estimate', 999),
      subscription('mixed', 'calls', 3), subscription('mixed', 'tokens', 100),
      usd('estimate-other', 'estimate', 20)
    ] }),
    row('b', { charges: [usd('settled', 'actual', 100), subscription('settled', 'calls', 2)] }),
    row('c', { charges: [subscription('sub-only', 'calls', 1)] }),
    row('d', { charges: [] }),
    row('e')
  ]);
  assert.deepEqual(actual.charges.actual, { unit: 'usd_micro', amount: 100, requests: 2, knownSamples: 2, missingSamples: 3, overflow: false });
  assert.deepEqual(actual.charges.estimate, { unit: 'usd_micro', amount: 20, requests: 1, knownSamples: 1, missingSamples: 4, overflow: false });
  assert.deepEqual(actual.charges.subscription, [
    { unit: 'calls', amount: 6, requests: 3, knownSamples: 3, missingSamples: 2, overflow: false },
    { unit: 'tokens', amount: 100, requests: 1, knownSamples: 1, missingSamples: 4, overflow: false }
  ]);
  assert.equal(actual.charges.missingSamples, 2);
  assert.equal(actual.charges.unsettledSamples, 4);
  assert.equal(group([row('free', { charges: [usd('zero', 'actual', 0)] })]).charges.actual.amount, 0);
  assert.equal(group([row('unknown')]).charges.actual.amount, null);
});

test('费用归属跨组核对，同请求的同类冲突整笔排除，包括有实际款的估算冲突', () => {
  const rows = [
    row('a', { charges: [
      usd('cross-task', 'actual', 10), usd('amount-conflict', 'actual', 20),
      usd('amount-conflict', 'estimate', 25), usd('amount-conflict', 'estimate', 26),
      subscription('unit-conflict', 'calls', 2), subscription('unit-conflict', 'calls', 3),
      usd('shared-with-disputed', 'actual', 99), usd('valid', 'actual', 5)
    ] }),
    row('b', { channel: 'dsh', charges: [usd('cross-task', 'estimate', 10)] }),
    row('disputed', { charges: [usd('shared-with-disputed', 'actual', 99)] }),
    row('disputed', { outcome: 'accepted', charges: [] })
  ];
  const actual = summarizePerformance(rows);
  assert.equal(actual.conflictedTasks, 1);
  assert.equal(actual.conflictedCharges, 4);
  assert.equal(actual.chargeOwnershipConflicts, 2);
  assert.equal(actual.chargeAmountConflicts, 2);
  const codex = actual.groups.find(g => g.channel === 'codex');
  assert.equal(codex.charges.actual.amount, 5);
  assert.equal(codex.charges.estimate.amount, null);
  assert.deepEqual(codex.charges.subscription, []);
  assert.equal(codex.charges.conflictedSamples, 1);
  assert.equal(codex.charges.unsettledSamples, 1);
  const dsh = actual.groups.find(g => g.channel === 'dsh');
  assert.equal(dsh.charges.missingSamples, 1);
  assert.equal(dsh.charges.actual.amount, null);
});

test('非法任务隔离，非法 options 报固定错误，输出不包含原值或内部 ID', () => {
  const secret = 'PRIVATE-raw-text';
  const accessor = row('get');
  Object.defineProperty(accessor, 'difficulty', { enumerable: true, get() { assert.fail(secret); } });
  const rows = [
    null, [], { id: '' }, row(secret, { effort: {} }), row('r', { reworkCount: -1 }),
    row('m', { manualIntervention: 'true' }), row('d', { durationMs: 0.5 }),
    row('bad-cost', { charges: [usd(secret, 'actual', -1)] }),
    row('bad-unit', { charges: [{ ...usd(secret, 'estimate', 1), unit: 'USD' }] }),
    row('bad-kind', { charges: [usd(secret, 'discount', 1)] }),
    row('raw', { prompt: secret }), row('unsafe', { durationMs: Number.MAX_SAFE_INTEGER + 1 }),
    row('sparse', { charges: new Array(1) }), accessor, row('ok', { reworkCount: 0 })
  ];
  const actual = summarizePerformance(rows);
  assert.equal(actual.inputRows, rows.length);
  assert.equal(actual.invalidRows, rows.length - 1);
  assert.equal(actual.groups[0].samples, 1);
  assert.equal(actual.groups[0].durationMs.total, null);
  assert.doesNotMatch(JSON.stringify(actual), /PRIVATE|bad-cost|prompt|unsafe/);
  for (const minSamples of [0, -1, '5', null, 1.1, Infinity]) {
    assert.throws(() => summarizePerformance([], { minSamples }), /minSamples/);
  }
  assert.throws(() => summarizePerformance(secret), error => !error.message.includes(secret));
});

test('非法行与有效任务同号时隔离整个任务，争议费用不转归其它任务', () => {
  const rows = [
    row('same', { charges: [usd('request', 'actual', 10)] }),
    row('same', { extra: '无效字段' }),
    row('other', { charges: [usd('request', 'actual', 10)] })
  ];
  const output = summarizePerformance(rows);
  assert.deepEqual(output, summarizePerformance(rows.toReversed()));
  assert.equal(output.invalidRows, 1);
  assert.equal(output.conflictedTasks, 1);
  assert.equal(output.conflictedTaskRows, 2);
  assert.equal(output.chargeOwnershipConflicts, 1);
  assert.equal(output.groups[0].samples, 1);
  assert.equal(output.groups[0].charges.actual.amount, null);
});

test('安全整数溢出显式报告，已知样本数和其它费用均保留', () => {
  const max = Number.MAX_SAFE_INTEGER;
  const rows = [
    row('a', { reworkCount: max, durationMs: max, charges: [usd('a', 'actual', max), subscription('a', 'tokens', max)] }),
    row('b', { reworkCount: 1, durationMs: 0, charges: [usd('b', 'actual', 1), subscription('b', 'tokens', 1)] })
  ];
  const actual = summarizePerformance(rows);
  assert.deepEqual(actual, summarizePerformance(rows.toReversed()));
  assert.equal(actual.overflowedTotals, 3);
  const [summary] = actual.groups;
  assert.deepEqual(summary.rework, { total: null, knownSamples: 2, overflow: true });
  assert.deepEqual(summary.durationMs, { total: max, knownSamples: 2, overflow: false });
  assert.equal(summary.charges.actual.amount, null);
  assert.equal(summary.charges.actual.overflow, true);
  assert.equal(summary.charges.actual.knownSamples, 2);
  assert.equal(summary.charges.subscription[0].overflow, true);
  assert.equal(summary.charges.estimate.overflow, false);
});
