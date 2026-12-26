import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizePerformance } from '../../core/model-performance.mjs';
import { rankModels } from '../../core/model-recommendation.mjs';

const taskType = 'coding', difficulty = 'medium';
const models = ['quality', 'cost', 'speed', 'balanced'].map(model => ({ channel: 'codex_desktop', model, effort: 'high' }));
const example = ({channel, model, effort}, { passes = 4, cost = 500_000, duration = 30_000, samples = 5 } = {}) =>
  Array.from({ length: samples }, (_, i) => {
    const id = JSON.stringify([channel, model, effort, i]);
    return {
      id, taskType, difficulty, channel, model, effort: effort || null,
      outcome: i < passes ? 'accepted' : 'rejected', reworkCount: 0,
      charges: cost === null ? [] : [{ id, kind: 'actual', amount: cost, unit: 'usd_micro' }],
      durationMs: duration
    };
  });
const stats = rows => summarizePerformance(rows).groups;
const rank = (groups, candidates = models, preference, context = {}) =>
  rankModels({ groups, candidates, taskType, difficulty, preference, ...context });

test('四种偏好按各自可复算的规则选出不同候选，默认均衡', () => {
  const groups = stats(models.flatMap((candidate, i) => example(candidate, [
    { passes: 5, cost: 3_000_000, duration: 300_000 },
    { passes: 2, cost: 100_000, duration: 180_000 },
    { passes: 2, cost: 2_000_000, duration: 5_000 },
    { passes: 4, cost: 500_000, duration: 30_000 }
  ][i])));
  for (const [index, preference] of ['quality', 'cost', 'speed', 'balanced'].entries()) {
    const result = rank(groups, models, preference);
    assert.equal(result.winner, index);
    assert.deepEqual(result.rows.map(row => row.index), [0, 1, 2, 3]);
    assert.ok(result.rows.every(row => row.reason === 'eligible'));
  }
  const result = rank(groups);
  const [row] = result.rows.slice(-1);
  assert.deepEqual(row, {
    index: 3, samples: 5, denominator: 5, firstPassRate: 4 / 5, meanCostMicros: 500_000,
    meanDurationMs: 30_000, score: (4 / 5 + 1 / 1.5 + 1 / 1.5) / 3, reason: 'eligible'
  });
  assert.equal(result.winner, 3);
});

test('同分弃权，候选和分组排序不影响平局，也不修改输入', () => {
  const candidates = models.slice(0, 2).map(Object.freeze);
  const groups = stats(candidates.flatMap(candidate => example(candidate)));
  const before = structuredClone(groups);
  for (const group of groups) Object.freeze(group);
  Object.freeze(candidates);
  Object.freeze(groups);
  for (const preference of ['quality', 'cost', 'speed', 'balanced']) {
    const first = rank(groups, candidates, preference);
    const reversed = rank(groups.toReversed(), candidates.toReversed(), preference);
    assert.equal(first.winner, null);
    assert.deepEqual(first, reversed);
    assert.ok(first.rows.every(row => row.score !== null));
  }
  assert.deepEqual(groups, before);
});

test('只用同渠道、同模型版本与精确推理强度，同一分组匹配多次便禁用', () => {
  const candidates = [
    { model: 'shared-v1', channel: 'codex', effort: '' },
    { model: 'shared-v1', channel: 'claude', effort: 'high' },
    { model: 'shared-v1', channel: 'codex', effort: 'high' },
    { model: 'shared-v2', channel: 'codex', effort: '' },
    { model: null, channel: 'codex', effort: '' },
    { model: 'ambiguous', channel: 'codex', effort: '' }
  ];
  const [local, claude, codexHigh] = candidates;
  const rows = [
    ...example(local, { passes: 3 }), ...example(claude, { passes: 4 }), ...example(codexHigh, { passes: 5 }),
    ...example(candidates[5]), ...example(candidates[3]).map(row => ({ ...row, taskType: 'research' })),
    ...example(candidates[3]).map(row => ({ ...row, id: 'unknown-' + row.id, difficulty: null }))
  ];
  const groups = stats(rows);
  const duplicate = groups.find(group => group.model === 'ambiguous');
  const result = rank([...groups, { ...duplicate }], candidates, 'quality');
  assert.equal(result.winner, 2);
  assert.deepEqual(result.rows.map(row => row.reason), ['eligible', 'eligible', 'eligible', 'insufficient', 'invalid', 'invalid']);
  assert.deepEqual(result.rows.slice(0, 3).map(row => row.firstPassRate), [3 / 5, 4 / 5, 1]);
  assert.equal(rank(groups, candidates, 'quality', { difficulty: null }).winner, null);
  assert.equal(rank(groups, [{ ...local, effort: null }], 'quality').winner, null);
});

test('样本门槛按有效分母，未验收与缺失返工不可替代完整验收', () => {
  const [candidate] = models;
  const tiny = example(candidate, { samples: 4 });
  assert.equal(rank(stats(tiny), [candidate], 'quality').rows[0].reason, 'insufficient');
  const qualified = example(candidate);
  const extra = { ...qualified[0], id: 'private-extra', outcome: 'answered' };
  const unknownRework = { ...qualified[0], id: 'private-extra', reworkCount: undefined };
  for (const row of [extra, unknownRework]) {
    const result = rank(stats([...qualified, row]), [candidate], 'quality');
    assert.equal(result.winner, null);
    assert.equal(result.rows[0].denominator, 5);
    assert.equal(result.rows[0].reason, 'incomplete');
    assert.doesNotMatch(JSON.stringify(result), /private-extra/);
  }
  const timeout = [...qualified.slice(0, 4), { ...qualified[4], outcome: 'timeout', reworkCount: undefined }];
  assert.equal(rank(stats(timeout), [candidate], 'quality').rows[0].denominator, 5);
  assert.equal(rank(stats(timeout), [candidate], 'quality').winner, 0);
});

test('造假的分母、比例、返工和结果计数都无资格', () => {
  const [candidate] = models;
  const [good] = stats(example(candidate));
  for (const changes of [
    { samples: 7 }, { firstPassDenominator: 6 }, { firstPassDenominator: 4, firstPassRate: 1 },
    { firstPasses: 5, firstPassRate: 1 }, { firstPassRate: Infinity }, { firstPassRate: 0 },
    { unverified: -1 }, { rejected: 0.5 }, { accepted: '4' }, { rework: { ...good.rework, knownSamples: 2 } }
  ]) {
    const result = rank([{ ...good, ...changes }], [candidate], 'quality');
    assert.equal(result.winner, null);
    assert.equal(result.rows[0].reason, 'invalid');
  }
  assert.equal(rank([good], [candidate], 'cheapest').winner, null);
});

test('实扣完整且金额真实为零才可排成本，估算和未结的零值不会获推荐', () => {
  const [zero, missing, partial] = models;
  const zeroRows = example(zero, { cost: 0 });
  const missingRows = example(missing, { cost: 0 }).map(row => ({ ...row, charges: [{ ...row.charges[0], kind: 'estimate' }] }));
  const partialRows = example(partial, { cost: 0 });
  partialRows[0].charges.push({ id: 'unsettled', kind: 'estimate', amount: 2, unit: 'usd_micro' });
  const groups = stats([...zeroRows, ...missingRows, ...partialRows]);
  const result = rank(groups, [missing, partial, zero], 'cost');
  assert.equal(result.winner, 2);
  assert.deepEqual(result.rows.map(row => row.meanCostMicros), [null, null, 0]);
  assert.deepEqual(result.rows.map(row => row.reason), ['incomplete', 'incomplete', 'eligible']);
  assert.equal(rank(groups, [missing], 'quality').winner, 0);
  assert.equal(rank(groups, [missing], 'balanced').winner, null);
});

test('完整耗时才可排速度，完全失败的候选不会因低价或速度抢占推荐', () => {
  const [complete, missing, failed, allReworked] = models;
  const reworked = example(allReworked, { passes: 5, cost: 0, duration: 0 }).map(row => ({ ...row, reworkCount: 1 }));
  const groups = stats([
    ...example(complete, { duration: 2000 }), ...example(missing, { duration: null }),
    ...example(failed, { passes: 0, cost: 0, duration: 0 }), ...reworked
  ]);
  for (const preference of ['cost', 'speed', 'balanced']) {
    assert.equal(rank(groups, [complete, failed], preference).winner, 0);
    assert.equal(rank(groups, [failed], preference).winner, null);
  }
  assert.equal(rank(groups, [allReworked], 'quality').winner, 0);
  assert.equal(rank(groups, [missing], 'speed').rows[0].reason, 'incomplete');
  assert.equal(rank(groups, [missing], 'quality').winner, 0);
  const good = groups.find(group => group.model === complete.model);
  for (const durationMs of [
    { ...good.durationMs, total: -1 }, { ...good.durationMs, total: null, overflow: true }
  ]) assert.equal(rank([{ ...good, durationMs }], [complete], 'speed').winner, null);
});
