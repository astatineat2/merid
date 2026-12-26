const preferences = new Set(['quality', 'cost', 'speed', 'balanced']);
const sampleFloor = 5;
const count = value => Number.isSafeInteger(value) && value >= 0;
const label = value => typeof value === 'string' && value.trim().length > 0;
const effortLabel = value => value === null || label(value);

function groupKey({ taskType, difficulty, channel, model, effort } = {}) {
  if ([taskType, difficulty, channel, model].every(label) && effortLabel(effort))
    return JSON.stringify([taskType, difficulty, channel, model, effort]);
}

function assessQuality(group) {
  const { samples, accepted, rejected, timeouts, unverified, firstPasses: passes,
    firstPassDenominator: denominator, firstPassRate: rate, rework } = group;
  if (![samples, accepted, rejected, timeouts, unverified, passes, denominator].every(count) ||
      accepted + rejected + timeouts + unverified !== samples ||
      denominator < rejected + timeouts || denominator > samples - unverified ||
      passes > denominator - rejected - timeouts || rate !== (denominator ? passes / denominator : null)) return;
  if (rework !== undefined) {
    const known = denominator - rejected - timeouts;
    if (!count(rework?.knownSamples) || rework.knownSamples < known ||
        rework.knownSamples > known + samples - accepted ||
        (rework.overflow !== true && known > passes && (!count(rework.total) || rework.total < known - passes))) return;
  }
  return { samples, accepted, denominator, rate };
}

function comparableCost(charges, samples) {
  const actual = charges?.actual;
  if (samples === 0 || actual?.unit !== 'usd_micro' || !count(actual.amount) ||
      actual.overflow !== false || actual.knownSamples !== samples || actual.missingSamples !== 0 ||
      !count(actual.requests) || actual.requests < samples ||
      charges.unsettledSamples !== 0 || charges.conflictedSamples !== 0 || charges.missingSamples !== 0 ||
      (charges.estimate !== undefined && charges.estimate?.knownSamples !== 0)) return null;
  return actual.amount / samples;
}

function comparableDuration(duration, samples) {
  return samples > 0 && duration?.knownSamples === samples && duration.overflow === false && count(duration.total)
    ? duration.total / samples : null;
}

function scoreFor(preference, rate, cost, duration) {
  if (preference === 'quality') return rate;
  // Fixed references make scores reproducible independently of the other candidates.
  const costScore = cost === null ? null : 1 / (1 + cost / 1_000_000);
  const speedScore = duration === null ? null : 1 / (1 + duration / 60_000);
  if (preference === 'cost') return costScore;
  if (preference === 'speed') return speedScore;
  return costScore === null || speedScore === null ? null : (rate + costScore + speedScore) / 3;
}

function evaluate(index, group, valid) {
  const row = { index, samples: 0, denominator: 0, firstPassRate: null,
    meanCostMicros: null, meanDurationMs: null, score: null, reason: 'invalid' };
  if (!valid || group === null) return row;
  if (!group) return { ...row, reason: 'insufficient' };
  const quality = assessQuality(group);
  if (!quality) return row;
  const { samples, accepted, denominator, rate } = quality;
  const meanCostMicros = comparableCost(group.charges, samples);
  const meanDurationMs = comparableDuration(group.durationMs, samples);
  Object.assign(row, { samples, denominator, firstPassRate: rate, meanCostMicros, meanDurationMs });
  if (denominator < sampleFloor || group.insufficientSamples === true) row.reason = 'insufficient';
  else if (samples !== denominator) row.reason = 'incomplete';
  else if (accepted === 0) row.reason = 'no_acceptance';
  else row.reason = 'eligible';
  return row;
}

export function rankModels({ groups, candidates, taskType, difficulty, preference = 'balanced' } = {}) {
  if (!Array.isArray(candidates)) return { winner: null, rows: [] };
  const valid = Array.isArray(groups) && label(taskType) && label(difficulty) && preferences.has(preference);
  const byKey = new Map();
  if (valid) {
    for (const group of groups) {
      if (!group || group.taskType !== taskType || group.difficulty !== difficulty) continue;
      const key = groupKey(group);
      if (key !== undefined) byKey.set(key, byKey.has(key) ? null : group);
    }
  }
  const rows = Array.from(candidates, (candidate, index) => {
    const { channel, model, effort } = candidate ?? {};
    const key = valid && typeof effort === 'string'
      ? groupKey({ taskType, difficulty, channel, model, effort: effort === '' ? null : effort }) : undefined;
    const row = evaluate(index, byKey.get(key), key !== undefined);
    if (row.reason === 'eligible') {
      row.score = scoreFor(preference, row.firstPassRate, row.meanCostMicros, row.meanDurationMs);
      if (row.score === null) row.reason = 'incomplete';
    }
    return row;
  });
  let winner = null, best = -Infinity;
  for (const { index, score } of rows) {
    if (score === null) continue;
    // Near-equal floating-point scores also abstain.
    if (Math.abs(score - best) <= Number.EPSILON) winner = null;
    else if (score > best) winner = index;
    best = Math.max(best, score);
  }
  return { winner, rows };
}
