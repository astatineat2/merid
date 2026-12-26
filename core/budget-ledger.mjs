import {mkdirSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {redact, redactData} from './redactor.mjs';
import {initBillClaims,withBillOwnership} from './bill-ownership.mjs';

const decimalPlaces = 9;
const unit = 10 ** decimalPlaces;
const maxAmount = 2n ** 63n - 1n;
const modes = new Set(['strict', 'shared', 'elastic', 'observe']);
const bases = new Set(['cc_usd', 'provider', 'cny']);
const kinds = new Set(['estimate', 'actual', 'unknown', 'release']);
const validId = value => typeof value === 'string' && value.trim() && !value.includes('\0');
const smaller = (a, b) => a < b ? a : b;
const positive = value => value > 0n ? value : 0n;
const major = value => value === null ? null : Number(value) / unit;

// Parse the decimal representation, rounding caps down and liabilities up.
function fixed(value, roundUp = false) {
  if (!Number.isFinite(value) || value < 0) throw new RangeError('Invalid budget amount');
  const [decimal, exponent = '0'] = value.toString().split('e');
  const [whole, fraction = ''] = decimal.split('.');
  const digits = BigInt(whole + fraction);
  const shift = decimalPlaces + Number(exponent) - fraction.length;
  const divisor = 10n ** BigInt(Math.max(0, -shift));
  const scaled = digits * 10n ** BigInt(Math.max(0, shift));
  const amount = (scaled + (roundUp ? divisor - 1n : 0n)) / divisor;
  if (amount > maxAmount) throw new RangeError('Budget amount exceeds SQLite integer range');
  return amount;
}

function normalizePolicy(policy) {
  if (!modes.has(policy?.mode) || !bases.has(policy?.basis)) {
    throw new TypeError('Invalid budget mode or basis');
  }
  const {mode, basis, limit, models = {}, tasks = {}, flex = 0, globalLimit} = policy;
  for (const amount of [limit, flex, ...(globalLimit === undefined ? [] : [globalLimit])]) {
    fixed(amount);
  }
  for (const limits of [models, tasks]) {
    if (!limits || typeof limits !== 'object' || Array.isArray(limits) ||
        ![null, Object.prototype].includes(Object.getPrototypeOf(limits))) {
      throw new TypeError('Budget partitions must map IDs to amounts');
    }
    for (const [id, amount] of Object.entries(limits)) {
      if (!validId(id)) throw new TypeError('Invalid budget partition ID');
      fixed(amount);
    }
  }
  return {mode, basis, limit, models, tasks, flex, ...(globalLimit === undefined ? {} : {globalLimit})};
}

function caps(policy) {
  const partitioned = policy.mode === 'strict' || policy.mode === 'elastic';
  const partitions = limits => new Map(partitioned
    ? Object.entries(limits).map(([id, amount]) => [id, fixed(amount)])
    : []);
  const limit = fixed(policy.limit);
  const models = partitions(policy.models);
  const allocated = [...models.values()].reduce((sum, amount) => sum + amount, 0n);
  return {
    mode: policy.mode,
    limit, models,
    unallocatedModels: models.size ? positive(limit - allocated) : null,
    tasks: partitions(policy.tasks),
    flex: policy.mode === 'elastic' ? fixed(policy.flex) : 0n,
  };
}

function exposure(row) {
  const pending = row.actual === null && (!row.released || Boolean(row.unknown || row.boundInvalid));
  const estimated = row.actual === null ? row.estimate ?? 0n : 0n;
  const settled = row.actual ?? 0n;
  const reserved = pending && row.bound !== null ? positive(row.bound - estimated) : 0n;
  return {
    settled, estimated, reserved, used: settled + estimated + reserved,
    unknown: row.actual === null && (Boolean(row.unknown || row.boundInvalid) || (pending && row.bound === null)),
    unbounded: pending && (row.bound === null || Boolean(row.boundInvalid)),
  };
}

function totals(rows, basis) {
  const result = {settled: 0n, estimated: 0n, reserved: 0n, used: 0n,
    unknownCount: 0, unboundedCount: 0, incomparableCount: 0};
  for (const row of rows) {
    const item = row.exposure;
    if (row.basis !== basis) {
      if (item.used > 0n || item.unbounded) result.incomparableCount++;
      continue;
    }
    for (const field of ['settled', 'estimated', 'reserved', 'used']) result[field] += item[field];
    if (item.unknown) result.unknownCount++;
    if (item.unbounded) result.unboundedCount++;
  }
  return result;
}

function balance(summary, limit) {
  const remaining = limit === null ? null : limit - summary.used;
  return {
    ...summary,
    settled: major(summary.settled), estimated: major(summary.estimated),
    reserved: major(summary.reserved), used: major(summary.used), limit: major(limit),
    remaining: major(remaining),
    available: remaining === null || summary.unboundedCount || summary.incomparableCount
      ? null : major(positive(remaining)),
  };
}

function budgetAllocation(rows, limits) {
  // Assign ordinary funds in reservation order and charge each excess slice to flex once.
  const modelSpend = new Map();
  const taskSpend = new Map();
  let ordinary = 0n;
  let flex = 0n;
  for (const {model, task, exposure: {used}} of rows) {
    let within = smaller(used, positive(limits.limit - ordinary));
    const modelPool = limits.models.has(model) ? model : null;
    const modelCap = limits.models.get(model) ?? limits.unallocatedModels;
    if (modelCap !== null) {
      within = smaller(within, positive(modelCap - (modelSpend.get(modelPool) ?? 0n)));
    }
    if (limits.tasks.has(task)) {
      within = smaller(within, positive(limits.tasks.get(task) - (taskSpend.get(task) ?? 0n)));
    }
    ordinary += within;
    modelSpend.set(modelPool, (modelSpend.get(modelPool) ?? 0n) + within);
    taskSpend.set(task, (taskSpend.get(task) ?? 0n) + within);
    flex += used - within;
  }
  return flex;
}

function checkCaps(rows, used, next, limits) {
  if (used >= limits.limit + limits.flex || used + next.exposure.used > limits.limit + limits.flex) {
    return {denial: 'project_limit'};
  }
  if (limits.mode === 'strict') {
    const modelIsCapped = limits.models.has(next.model);
    const modelCap = limits.models.get(next.model) ?? limits.unallocatedModels;
    let modelUsed = next.exposure.used;
    let taskUsed = next.exposure.used;
    for (const row of rows) {
      const sameModelPool = modelIsCapped ? row.model === next.model : !limits.models.has(row.model);
      if (sameModelPool) modelUsed += row.exposure.used;
      if (row.task === next.task) taskUsed += row.exposure.used;
    }
    if (modelCap !== null && modelUsed > modelCap) return {denial: 'model_limit'};
    if (limits.tasks.has(next.task) && taskUsed > limits.tasks.get(next.task)) return {denial: 'task_limit'};
  }
  if (limits.mode !== 'elastic') return {};
  const before = budgetAllocation(rows, limits);
  const after = budgetAllocation([...rows, next], limits);
  if (after > limits.flex) return {denial: 'flex_limit'};
  return {flexUsed: after - before, flexRemaining: limits.flex - after};
}

function partitionBalances(rows, basis, field, ...limits) {
  const groups = new Map();
  for (const limit of limits) for (const id of limit.keys()) groups.set(id, []);
  for (const row of rows) {
    const id = row[field];
    if (id === null) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  return Object.fromEntries([...groups].map(([id, group]) => {
    const limit = limits.map(map => map.get(id)).filter(value => value !== undefined)
      .reduce((minimum, value) => minimum === null ? value : smaller(minimum, value), null);
    return [id, balance(totals(group, basis), limit)];
  }));
}

// Match only the job bound at reservation. A project snapshot or a model name
// cannot identify a bill. Keep all ledger amounts in nanos until the final rounding.
export function readPerformanceCharges(home,project){
  const file=join(home,'budget-ledger.sqlite'),byKey=new Map();
  if(!statSync(file,{throwIfNoEntry:false}))return byKey;
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const query=db.prepare(`SELECT json_extract(h.data,'$.workflowKey') AS workflowKey,
      r.requestId,r.basis,r.estimate,r.actual FROM history h JOIN requests r
      ON r.requestId=json_extract(h.data,'$.requestId') AND h.project=r.project
      WHERE h.project=? AND h.kind='reserve' AND json_extract(h.data,'$.workflowKey') IS NOT NULL`);
    query.setReadBigInts(true);
    for(const {workflowKey,requestId,basis,estimate,actual} of query.iterate(project)){
      if(!byKey.has(workflowKey))byKey.set(workflowKey,[]);
      if(basis!=='cc_usd'||(actual??estimate)==null)continue;
      const amount=Number(((actual??estimate)+500n)/1000n);
      byKey.get(workflowKey).push({id:'ledger:'+requestId,amount,unit:'usd_micro',kind:actual===null?'estimate':'actual'});
    }
    return byKey;
  }finally{db.close()}
}

export class BudgetLedger {
  #db;
  #file;

  constructor(home) {
    if (typeof home !== 'string' || !home.trim()) throw new TypeError('Invalid budget state directory');
    mkdirSync(home, {recursive: true});
    this.#file = join(home, 'budget-ledger.sqlite');
    this.#db = new DatabaseSync(this.#file);
    try {
      this.#db.exec('PRAGMA busy_timeout = 10000');
      this.#transaction(() => this.#db.exec(`
        CREATE TABLE IF NOT EXISTS policy (
          project TEXT PRIMARY KEY, current TEXT NOT NULL, authorization TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS global_budget (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), basis TEXT NOT NULL, amount INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS requests (
          requestId TEXT PRIMARY KEY, project TEXT NOT NULL, model TEXT, task TEXT, basis TEXT NOT NULL,
          bound INTEGER, estimate INTEGER, actual INTEGER, released INTEGER NOT NULL DEFAULT 0,
          unknown INTEGER NOT NULL DEFAULT 0, boundInvalid INTEGER NOT NULL DEFAULT 0, billId TEXT UNIQUE
        ) STRICT;
        CREATE INDEX IF NOT EXISTS requests_project ON requests(project);
        CREATE TABLE IF NOT EXISTS history (
          seq INTEGER PRIMARY KEY, project TEXT NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS history_project ON history(project);
      `));
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  #transaction(run, readOnly = false) {
    this.#db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = run();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #integers(sql) {
    const statement = this.#db.prepare(sql);
    statement.setReadBigInts(true);
    return statement;
  }

  #policy(project) {
    const row = this.#db.prepare('SELECT current, authorization FROM policy WHERE project = ?').get(project);
    return row
      ? {policy: JSON.parse(row.current), authorization: JSON.parse(row.authorization)}
      : {policy: null, authorization: null};
  }

  #global() {
    return this.#integers('SELECT basis, amount FROM global_budget').get();
  }

  #rows(project) {
    const rows = project === undefined
      ? this.#integers('SELECT * FROM requests ORDER BY rowid').all()
      : this.#integers('SELECT * FROM requests WHERE project = ? ORDER BY rowid').all(project);
    return rows.map(row => ({...row, exposure: exposure(row)}));
  }

  #record(project, kind, data) {
    this.#db.prepare('INSERT INTO history(project, kind, at, data) VALUES (?, ?, ?, ?)')
      .run(project, kind, new Date().toISOString(), JSON.stringify(data));
  }

  configure(project, policy, {reauthorize = false} = {}) {
    if (!validId(project)) throw new TypeError('Invalid budget project ID');
    const normalized = normalizePolicy(policy);
    this.#transaction(() => {
      const previous = this.#policy(project).authorization;
      if (previous && previous.basis !== normalized.basis) {
        throw new RangeError('Cannot change the basis of an existing budget authorization');
      }
      const global = this.#global();
      if (normalized.globalLimit !== undefined) {
        if (global && global.basis !== normalized.basis) {
          throw new RangeError('Global budget requires one control basis');
        }
        this.#db.prepare(`
          INSERT INTO global_budget VALUES (1, ?, ?)
          ON CONFLICT(singleton) DO UPDATE SET amount = CASE WHEN ? THEN excluded.amount ELSE min(amount, excluded.amount) END
        `).run(normalized.basis, fixed(normalized.globalLimit), Number(reauthorize === true));
      }
      const {globalLimit, ...authorization} = normalized;
      this.#db.prepare(`
        INSERT INTO policy VALUES (?, ?, ?)
        ON CONFLICT(project) DO UPDATE SET current = excluded.current, authorization = excluded.authorization
      `).run(project, JSON.stringify(normalized), JSON.stringify(reauthorize === true ? authorization : previous ?? authorization));
      this.#record(project, 'configure', {policy: normalized, reauthorize: reauthorize === true});
    });
  }

  isEnabled(project) {
    if (!validId(project)) throw new TypeError('Invalid budget project ID');
    return Boolean(this.#db.prepare(`
      SELECT EXISTS(SELECT 1 FROM policy WHERE project = ?) OR EXISTS(SELECT 1 FROM global_budget) AS enabled
    `).get(project).enabled);
  }

  hasPolicies() {
    return Boolean(this.#db.prepare('SELECT EXISTS(SELECT 1 FROM policy) AS configured').get().configured);
  }

  reserve({project, model, task, requestId, bound, basis: declaredBasis, reason, workflowKey}) {
    if (!validId(project)) throw new TypeError('Invalid budget project ID');
    return this.#transaction(() => {
      const {policy, authorization} = this.#policy(project);
      const global = this.#global();
      const basis = policy?.basis ?? global?.basis ?? 'cc_usd';
      let ceiling = null;
      if (bound !== undefined && bound !== null) {
        try {
          ceiling = fixed(bound, true);
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
        }
      }
      const details = {
        requestId: validId(requestId) ? requestId : null, model: validId(model) ? model : null,
        task: validId(task) ? task : null, basis, bound: major(ceiling),
      };
      const deny = denial => {
        this.#record(project, 'denied', {...details, reason: denial});
        return {ok: false, reason: denial};
      };
      if (!details.requestId) return deny('invalid_request_id');
      if (this.#db.prepare('SELECT 1 FROM requests WHERE requestId = ?').get(requestId)) {
        return deny('duplicate_request');
      }
      if (declaredBasis !== undefined && declaredBasis !== basis) return deny('basis_mismatch');
      if ((policy || global) && ceiling === null) return deny('unreliable_bound');
      const next = {...details, exposure: {used: ceiling ?? 0n}};
      let allocation = {};
      if (global) {
        const summary = totals(this.#rows(), global.basis);
        if (global.basis !== basis || summary.incomparableCount) return deny('global_basis_mismatch');
        if (summary.unboundedCount) return deny('global_unbounded');
        if (summary.used >= global.amount || summary.used + ceiling > global.amount) return deny('global_limit');
      }
      if (policy) {
        const current = caps(policy);
        const authorized = caps(authorization);
        const rows = this.#rows(project);
        const summary = totals(rows, basis);
        if (summary.incomparableCount) return deny('project_basis_mismatch');
        if (summary.unboundedCount) return deny('project_unbounded');
        for (const [field, key] of [['model', 'models'], ['task', 'tasks']]) {
          if ((current[key].size || authorized[key].size) &&
              (!details[field] || rows.some(row => row.exposure.used > 0n && row[field] === null))) {
            return deny(field + '_unknown');
          }
        }
        const matching = rows.filter(row => row.basis === basis);
        const grant = checkCaps(matching, summary.used, next, authorized);
        allocation = checkCaps(matching, summary.used, next, current);
        const denial = allocation.denial ?? grant.denial;
        if (current.mode === 'observe' && !denial) {
          const warning = checkCaps(matching, summary.used, next, caps({...policy, mode: 'strict'})).denial;
          if (warning) this.#record(project, 'warning', {...details, reason: warning});
        }
        if (denial) return deny(denial);
        const flexUsed = [allocation.flexUsed, grant.flexUsed].reduce((max, value = 0n) => value > max ? value : max, 0n);
        if (flexUsed > 0n && (typeof reason !== 'string' || !reason.trim())) return deny('flex_reason_required');
        const balances = [allocation.flexRemaining, grant.flexRemaining].filter(value => value !== undefined);
        allocation = balances.length
          ? {flexUsed: major(flexUsed), flexRemaining: major(balances.reduce(smaller))}
          : {};
      }
      this.#db.prepare(`
        INSERT INTO requests(requestId, project, model, task, basis, bound) VALUES (?, ?, ?, ?, ?, ?)
      `).run(requestId, project, details.model, details.task, basis, ceiling);
      this.#record(project, 'reserve', {
        ...details, ...allocation, ...(workflowKey?{workflowKey}:{}), reason: typeof reason === 'string' && reason.trim() ? redact(reason) : null,
      });
      return {ok: true, requestId, basis, bound: details.bound, ...allocation};
    });
  }

  reconcile({requestId, kind, amount, billId, usage}, {ownership} = {}) {
    if (!validId(requestId) || !kinds.has(kind)) throw new TypeError('Invalid budget reconciliation');
    if (billId != null && (kind !== 'actual' || !validId(billId))) throw new TypeError('Invalid budget bill ID');
    const charge = kind === 'estimate' || kind === 'actual' ? fixed(amount, true) : null;
    const metadata = usage == null ? null : redactData(JSON.parse(JSON.stringify(usage)));
    if (ownership && (kind !== 'actual' || billId == null || metadata?.basis !== 'cc_usd' ||
        metadata.source !== 'cc-switch')) throw new TypeError('Invalid budget bill ownership');
    const failed = reason => ({ok: false, reason});
    const transaction = () => this.#transaction(() => {
      const claim = ownership && initBillClaims(this.#db, ownership, this.#file);
      const source = ownership ? {billSource: ownership.source} : {};
      const row = this.#integers('SELECT * FROM requests WHERE requestId = ?').get(requestId);
      if (!row) return {ok: false, reason: 'request_not_found'};
      if (metadata?.basis != null && metadata.basis !== row.basis) return {ok: false, reason: 'basis_mismatch'};
      if (billId != null && this.#db.prepare('SELECT 1 FROM requests WHERE billId = ?').get(billId)) {
        return {ok: false, reason: 'duplicate_bill'};
      }
      if (row.actual !== null) {
        if (kind === 'actual' && row.billId === null && billId != null && row.actual === charge) {
          if (claim && !claim(billId)) return failed('duplicate_bill');
          this.#db.prepare('UPDATE requests SET billId = ? WHERE requestId = ?').run(billId, requestId);
          this.#record(row.project, 'bill_link', {requestId, basis: row.basis, billId, usage: metadata, ...source});
          return {ok: true, requestId, kind};
        }
        return {ok: false, reason: 'already_actual'};
      }
      if (kind === 'actual') {
        if (claim && !claim(billId)) return failed('duplicate_bill');
        this.#db.prepare('UPDATE requests SET actual = ?, billId = ?, unknown = 0 WHERE requestId = ?')
          .run(charge, billId ?? null, requestId);
      } else if (kind === 'estimate') {
        this.#db.prepare('UPDATE requests SET estimate = ?, boundInvalid = max(boundInvalid, ?) WHERE requestId = ?')
          .run(charge, row.bound === null || charge > row.bound ? 1 : 0, requestId);
      } else if (kind === 'unknown') {
        this.#db.prepare('UPDATE requests SET unknown = 1 WHERE requestId = ?').run(requestId);
      } else {
        this.#db.prepare('UPDATE requests SET released = 1 WHERE requestId = ?').run(requestId);
      }
      this.#record(row.project, kind, {
        requestId, basis: row.basis, amount: major(charge), billId: billId ?? null, usage: metadata, ...source,
      });
      return {ok: true, requestId, kind};
    });
    return ownership ? withBillOwnership(this.#db, ownership, transaction) : transaction();
  }

  snapshot(project) {
    if (!validId(project)) throw new TypeError('Invalid budget project ID');
    return this.#transaction(() => {
      const {policy, authorization} = this.#policy(project);
      const global = this.#global();
      const basis = policy?.basis ?? global?.basis ?? 'cc_usd';
      const rows = this.#rows(project);
      const active = policy ? caps(policy) : null;
      const hard = authorization ? caps(authorization) : null;
      const limit = hard ? smaller(hard.limit + hard.flex, active.limit + active.flex) : null;
      const globalBalance = global
        ? {basis: global.basis, ...balance(totals(this.#rows(), global.basis), global.amount)}
        : null;
      const summary = balance(totals(rows, basis), limit);
      const flexCaps = [active, hard].filter(cap => cap?.mode === 'elastic');
      const matching = rows.filter(row => row.basis === basis);
      let flex = null;
      for (const cap of flexCaps) {
        const used = budgetAllocation(matching, cap);
        const remaining = cap.flex - used;
        if (flex === null || remaining < flex.remaining) flex = {limit: cap.flex, used, remaining};
      }
      const globalBlocked = globalBalance && (globalBalance.available === null || global.basis !== basis);
      const projectBlocked = summary.unboundedCount || summary.incomparableCount;
      const available = globalBlocked || projectBlocked ? null : limit === null ? globalBalance?.available ?? null
        : Math.min(summary.available, globalBalance?.available ?? Infinity);
      const history = this.#db.prepare('SELECT seq, kind, at, data FROM history WHERE project = ? ORDER BY seq')
        .all(project).map(({seq, kind, at, data}) => ({seq, kind, at, ...JSON.parse(data)}));
      return {
        project, enabled: Boolean(policy || global), basis, policy, authorization, ...summary, available,
        models: partitionBalances(rows, basis, 'model', active?.models ?? new Map(), hard?.models ?? new Map()),
        tasks: partitionBalances(rows, basis, 'task', active?.tasks ?? new Map(), hard?.tasks ?? new Map()),
        flex: flex && {limit: major(flex.limit), used: major(flex.used), remaining: major(flex.remaining)},
        global: globalBalance, history,
        requests: rows.map(row => ({
          requestId: row.requestId, model: row.model, task: row.task, basis: row.basis,
          bound: major(row.bound), estimate: major(row.estimate), actual: major(row.actual),
          reserved: major(row.exposure.reserved), unknown: row.exposure.unknown, unbounded: row.exposure.unbounded,
          inFlight: row.actual === null && !row.released, billId: row.billId,
        })),
      };
    }, true);
  }

  close() {
    this.#db.close();
  }
}
