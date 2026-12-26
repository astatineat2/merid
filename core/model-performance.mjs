import { types } from 'node:util';

const dimensions = ['taskType', 'difficulty', 'channel', 'model', 'effort'];
const rowKeys = new Set(['id', ...dimensions, 'outcome', 'reworkCount', 'manualIntervention', 'durationMs', 'charges']);
const chargeKeys = new Set(['id', 'kind', 'amount', 'unit']);
const kinds = new Set(['actual', 'estimate', 'subscription']);
const outcomes = new Map([['accepted', 'accepted'], ['rejected', 'rejected'], ['timeout', 'timeouts']]);
const usd = 'usd_micro';
const max = BigInt(Number.MAX_SAFE_INTEGER);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const label = value => typeof value === 'string' && value.trim().length > 0;
const array = value => !types.isProxy(value) && Array.isArray(value) &&
  Object.getPrototypeOf(value) === Array.prototype;

function valid(condition) {
  if (!condition) throw new TypeError('Invalid row');
}

function values(input, allowed) {
  valid(input !== null && typeof input === 'object' && !types.isProxy(input));
  const prototype = Object.getPrototypeOf(input);
  valid(prototype === Object.prototype || prototype === null);
  const result = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    valid(allowed.has(key));
    const field = Object.getOwnPropertyDescriptor(input, key);
    valid(field.enumerable && Object.hasOwn(field, 'value'));
    result[key] = field.value;
  }
  return result;
}

function readCharges(input) {
  if (input == null) return [];
  valid(array(input) && Reflect.ownKeys(input).length === input.length + 1);
  const distinct = new Map();
  for (let index = 0; index < input.length; index++) {
    const field = Object.getOwnPropertyDescriptor(input, String(index));
    valid(field?.enumerable && Object.hasOwn(field, 'value'));
    const { id, kind, unit, amount } = values(field.value, chargeKeys);
    valid(label(id) && kinds.has(kind) && integer(amount) && (kind === 'subscription' ? label(unit) : unit === usd));
    const charge = [id, kind, unit, amount];
    distinct.set(JSON.stringify(charge), charge);
  }
  return [...distinct.keys()].sort().map(key => distinct.get(key));
}

function readTask(row) {
  const input = values(row, rowKeys);
  const { id, outcome, reworkCount, manualIntervention, durationMs, charges } = input;
  valid(label(id) && (outcome == null || typeof outcome === 'string'));
  valid(reworkCount == null || integer(reworkCount));
  valid(manualIntervention == null || typeof manualIntervention === 'boolean');
  valid(durationMs == null || integer(durationMs));
  const group = dimensions.map(field => {
    const value = input[field];
    valid(value == null || typeof value === 'string');
    return label(value) ? value : null;
  });
  return {
    group, outcome: outcome ?? null, reworkCount: reworkCount ?? null,
    manualIntervention: manualIntervention ?? null, durationMs: durationMs ?? null, charges: readCharges(charges)
  };
}

function collectTasks(rows, report) {
  const tasks = new Map();
  for (let index = 0; index < rows.length; index++) {
    const field = Object.getOwnPropertyDescriptor(rows, String(index));
    const row = field && Object.hasOwn(field, 'value') ? field.value : null;
    const id = row && typeof row === 'object' && !types.isProxy(row)
      ? Object.getOwnPropertyDescriptor(row, 'id')?.value : undefined;
    let task;
    try {
      valid(field?.enumerable);
      task = readTask(row);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      report.invalidRows++;
    }
    if (!label(id)) continue;
    const bucket = tasks.get(id) ?? { rows: 0, invalid: false, variants: new Map() };
    tasks.set(id, bucket);
    bucket.rows++;
    if (task) {
      const key = JSON.stringify(task);
      if (bucket.variants.has(key)) report.duplicateRows++;
      else bucket.variants.set(key, task);
    } else bucket.invalid = true;
  }
  return tasks;
}

function addCharge(requests, owner, [id, kind, unit, amount]) {
  const request = requests.get(id) ?? { owner, parts: new Map() };
  requests.set(id, request);
  if (request.owner !== owner) request.ownershipConflict = true;
  const key = kind === 'subscription' ? JSON.stringify([kind, unit]) : kind;
  const old = request.parts.get(key);
  if (old && old.amount !== amount) request.amountConflict = true;
  else request.parts.set(key, { kind, unit, amount });
}

function reconcile(tasks, report) {
  const requests = new Map();
  for (const [id, { rows, invalid, variants }] of tasks) {
    if (variants.size > 1 || (invalid && variants.size)) {
      report.conflictedTasks++;
      report.conflictedTaskRows += rows;
    }
    // Quarantined tasks can dispute ownership.
    for (const task of variants.values()) {
      for (const charge of task.charges) addCharge(requests, id, charge);
    }
  }
  for (const request of requests.values()) {
    const { ownershipConflict, amountConflict, parts } = request;
    if (ownershipConflict) report.chargeOwnershipConflicts++;
    if (amountConflict) report.chargeAmountConflicts++;
    request.conflicted = ownershipConflict || amountConflict;
    if (request.conflicted) report.conflictedCharges++;
    if (parts.has('actual')) parts.delete('estimate');
  }
  return requests;
}

const accumulator = () => ({ total: 0n, knownSamples: 0, requests: 0 });

function newGroup(labels) {
  return {
    dimensions: Object.fromEntries(dimensions.map((key, index) => [key, labels[index]])),
    samples: 0, accepted: 0, rejected: 0, timeouts: 0, unverified: 0,
    firstPasses: 0, acceptedWithKnownRework: 0,
    rework: accumulator(), manualIntervention: { tasks: 0, knownSamples: 0 }, durationMs: accumulator(),
    costs: {
      actual: accumulator(), estimate: accumulator(), subscription: new Map(),
      missingSamples: 0, unsettledSamples: 0, conflictedSamples: 0
    }
  };
}

function addSum(target, value) {
  if (value === null) return;
  target.total += BigInt(value);
  target.knownSamples++;
}

function addCosts(costs, task, requests) {
  const ids = new Set(task.charges.map(([id]) => id));
  const used = new Set();
  let conflicted = false;
  let unsettled = ids.size === 0;
  for (const id of ids) {
    const request = requests.get(id);
    if (request.conflicted) {
      conflicted = true;
      unsettled = true;
      continue;
    }
    if (!request.parts.has('actual')) unsettled = true;
    for (const { kind, unit, amount } of request.parts.values()) {
      if (kind === 'subscription' && !costs.subscription.has(unit)) costs.subscription.set(unit, accumulator());
      const metric = kind === 'subscription' ? costs.subscription.get(unit) : costs[kind];
      metric.total += BigInt(amount);
      metric.requests++;
      used.add(metric);
    }
  }
  for (const metric of used) metric.knownSamples++;
  if (used.size === 0) costs.missingSamples++;
  if (unsettled) costs.unsettledSamples++;
  if (conflicted) costs.conflictedSamples++;
}

function addTask(group, task, requests) {
  group.samples++;
  group[outcomes.get(task.outcome) ?? 'unverified']++;
  if (task.outcome === 'accepted' && task.reworkCount !== null) {
    group.acceptedWithKnownRework++;
    if (task.reworkCount === 0) group.firstPasses++;
  }
  addSum(group.rework, task.reworkCount);
  addSum(group.durationMs, task.durationMs);
  if (task.manualIntervention !== null) {
    group.manualIntervention.knownSamples++;
    if (task.manualIntervention) group.manualIntervention.tasks++;
  }
  addCosts(group.costs, task, requests);
}

function summarizeGroup(group, minSamples, report) {
  const { samples, accepted, rejected, timeouts, unverified, firstPasses, costs, manualIntervention } = group;
  const firstPassDenominator = group.acceptedWithKnownRework + rejected + timeouts;
  const total = (metric, key) => {
    const { knownSamples } = metric;
    const overflow = metric.total > max;
    if (overflow) report.overflowedTotals++;
    return { [key]: knownSamples && !overflow ? Number(metric.total) : null, knownSamples, overflow };
  };
  const fee = (unit, metric) => ({
    unit, ...total(metric, 'amount'), requests: metric.requests, missingSamples: samples - metric.knownSamples
  });
  return {
    ...group.dimensions, samples, accepted, rejected, timeouts, unverified, firstPasses, firstPassDenominator,
    firstPassRate: firstPassDenominator ? firstPasses / firstPassDenominator : null,
    insufficientSamples: firstPassDenominator < minSamples,
    rework: total(group.rework, 'total'),
    manualIntervention: manualIntervention.knownSamples ? manualIntervention : { tasks: null, knownSamples: 0 },
    durationMs: total(group.durationMs, 'total'),
    charges: {
      actual: fee(usd, costs.actual), estimate: fee(usd, costs.estimate),
      subscription: [...costs.subscription.keys()].sort().map(unit => fee(unit, costs.subscription.get(unit))),
      missingSamples: costs.missingSamples, unsettledSamples: costs.unsettledSamples, conflictedSamples: costs.conflictedSamples
    }
  };
}

export function summarizePerformance(rows, { minSamples = 5 } = {}) {
  if (!array(rows)) throw new TypeError('Invalid rows');
  if (!integer(minSamples) || minSamples === 0) throw new RangeError('Invalid minSamples');
  const report = {
    inputRows: rows.length, invalidRows: 0, duplicateRows: 0, conflictedTasks: 0, conflictedTaskRows: 0,
    conflictedCharges: 0, chargeOwnershipConflicts: 0, chargeAmountConflicts: 0, overflowedTotals: 0
  };
  const tasks = collectTasks(rows, report);
  const requests = reconcile(tasks, report);
  const groups = new Map();
  for (const { invalid, variants } of tasks.values()) {
    if (invalid || variants.size !== 1) continue;
    const task = variants.values().next().value;
    const key = JSON.stringify(task.group);
    const group = groups.get(key) ?? newGroup(task.group);
    groups.set(key, group);
    addTask(group, task, requests);
  }
  return {
    groups: [...groups.keys()].sort().map(key => summarizeGroup(groups.get(key), minSamples, report)),
    ...report
  };
}
