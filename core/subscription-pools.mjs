import {createHash} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {redact} from './redactor.mjs';

const channelsAllowed = new Set(['codex', 'desktop', 'claude', 'dsh', 'gemini']);
const sources = new Set(['manual', 'builtin', 'custom']);
const directions = new Set(['used', 'remaining']);
const places = 9;
const scale = 10 ** places;
const time = value => Number.isSafeInteger(value) && value >= 0;
const quota = value => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const positive = value => value > 0n ? value : 0n;
const asNumber = value => value === null ? null : Number(value) / scale;
const byName = (a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

function label(value) {
  const text = typeof value === 'string' ? value.normalize('NFC').trim() : '';
  if (!text || text.length > 256 || /\p{Cc}|:\/\/|\b(?:github_pat_|gh[o-su]_|xox[baprs]-|AIza)/u.test(text) ||
      redact(text) !== text) {
    throw new TypeError('Expected a subscription label or opaque identifier');
  }
  return text;
}

// Round snapshot capacity down and both reported usage and holds up.
function fixed(value, roundUp = false) {
  const [decimal, exponent = '0'] = value.toString().split('e');
  const fraction = decimal.split('.')[1]?.length ?? 0;
  const digits = BigInt(decimal.replace('.', ''));
  const shift = places + Number(exponent) - fraction;
  if (shift >= 0) return digits * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  return (digits + (roundUp ? divisor - 1n : 0n)) / divisor;
}

function normalizeWindows(windows) {
  if (!Array.isArray(windows)) throw new TypeError('Expected subscription quota windows');
  const names = new Set();
  return Array.from(windows, input => {
    const name = label(input?.name);
    if (names.has(name)) throw new TypeError('Duplicate subscription window');
    names.add(name);
    const {unit, direction = null, value = null, limit = null, resetAt = null} = input;
    if ((direction !== null && !directions.has(direction)) || (value !== null && !quota(value)) ||
        (limit !== null && !quota(limit)) || (resetAt !== null && !time(resetAt))) {
      throw new TypeError('Invalid subscription window data');
    }
    return {name, unit: unit == null ? null : label(unit), direction, value, limit, resetAt, missing: false};
  }).sort(byName);
}

function snapshotRemaining(window) {
  const {unit, direction, value, limit} = window;
  if (unit === null || value === null) return null;
  if (direction === 'used' && limit !== null) return positive(fixed(limit) - fixed(value, true));
  if (direction === 'remaining' && (limit === null || value <= limit)) return fixed(value);
  return null;
}

function currentWindows(previous, measured) {
  const names = new Set(measured.map(window => window.name));
  // A partial refresh cannot silently drop an applicable quota window.
  const missing = previous.filter(window => !names.has(window.name)).map(window => ({
    ...window, value: null, limit: null, resetAt: null, missing: true,
  }));
  return [...measured, ...missing].sort(byName);
}

function assess(pool, holds, now) {
  const {snapshot, ttlMs, failedAt} = pool;
  const windows = snapshot?.windows ?? [];
  const capturedAt = snapshot?.capturedAt ?? null;
  const failed = failedAt !== null && (capturedAt === null || capturedAt <= failedAt);
  const ttlExpired = capturedAt !== null && (now < capturedAt || now - capturedAt >= ttlMs);
  const stale = ttlExpired || windows.some(window => window.resetAt !== null && window.resetAt <= now);
  const details = windows.map(window => {
    const remaining = snapshotRemaining(window);
    let reserved = 0n;
    for (const hold of holds) {
      if (!Object.hasOwn(hold.units, window.name) || hold.windowUnits[window.name] !== window.unit) {
        reserved = null;
        break;
      }
      reserved += fixed(hold.units[window.name], true);
    }
    return {
      ...window, remaining, reserved,
      stale: ttlExpired || (window.resetAt !== null && window.resetAt <= now),
      available: failed || stale || remaining === null || reserved === null
        ? null : positive(remaining - reserved),
    };
  });
  let status = 'available';
  if (!details.length || details.some(window => window.available === null)) status = 'unknown';
  else if (details.some(window => window.available === 0n)) status = 'exhausted';
  return {status, failed, stale, windows: details};
}

function poolRow(row) {
  return {...row, channels: JSON.parse(row.channels), snapshot: row.snapshot === null ? null : JSON.parse(row.snapshot)};
}

export class SubscriptionPools {
  #db;

  constructor(home) {
    if (typeof home !== 'string' || !home.trim()) throw new TypeError('Invalid subscription state directory');
    mkdirSync(home, {recursive: true});
    this.#db = new DatabaseSync(join(home, 'subscription-pools.sqlite'));
    try {
      this.#db.exec('PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON');
      this.#transaction(() => this.#db.exec(`
        CREATE TABLE IF NOT EXISTS pools (
          id TEXT PRIMARY KEY, provider TEXT NOT NULL, account TEXT NOT NULL, plan TEXT NOT NULL,
          scope TEXT NOT NULL, channels TEXT NOT NULL, ttlMs INTEGER NOT NULL,
          snapshot TEXT, failedAt INTEGER, UNIQUE(provider, account, plan, scope)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS requests (
          requestId TEXT PRIMARY KEY, poolId TEXT NOT NULL REFERENCES pools(id), channel TEXT NOT NULL,
          units TEXT NOT NULL, windowUnits TEXT NOT NULL, reservedAt INTEGER NOT NULL,
          finishedAt INTEGER, reconciledAt INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS requests_active ON requests(poolId) WHERE reconciledAt IS NULL;
        CREATE TABLE IF NOT EXISTS history (
          seq INTEGER PRIMARY KEY, poolId TEXT NOT NULL REFERENCES pools(id), at INTEGER NOT NULL,
          kind TEXT NOT NULL, detail TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS history_pool ON history(poolId);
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

  #pool(id) {
    const row = this.#db.prepare('SELECT * FROM pools WHERE id = ?').get(id);
    return row ? poolRow(row) : null;
  }

  #holds(id) {
    return this.#db.prepare(`
      SELECT requestId, channel, units, windowUnits, reservedAt, finishedAt FROM requests
      WHERE poolId = ? AND reconciledAt IS NULL ORDER BY rowid
    `).all(id).map(row => ({...row, units: JSON.parse(row.units), windowUnits: JSON.parse(row.windowUnits)}));
  }

  #record(id, at, kind, detail = {}) {
    this.#db.prepare('INSERT INTO history(poolId, at, kind, detail) VALUES (?, ?, ?, ?)')
      .run(id, at, kind, JSON.stringify(detail));
  }

  #view(pool, now) {
    const holds = this.#holds(pool.id);
    const {windows, ...status} = assess(pool, holds, now);
    const {snapshot, ...identity} = pool;
    return {
      ...identity, ...status,
      source: snapshot?.source ?? null, capturedAt: snapshot?.capturedAt ?? null,
      windows: windows.map(window => ({
        ...window, remaining: asNumber(window.remaining), reserved: asNumber(window.reserved),
        available: asNumber(window.available),
      })),
      holds: holds.map(({windowUnits, ...hold}) => hold),
      history: this.#db.prepare('SELECT seq, at, kind, detail FROM history WHERE poolId = ? ORDER BY seq')
        .all(pool.id).map(({seq, at, kind, detail}) => ({seq, at, kind, ...JSON.parse(detail)})),
    };
  }

  save({provider, account, plan, scope, channels, ttlMs}) {
    // Provider and plan are labels. Account and scope may contain case-sensitive IDs.
    const identity = [label(provider).toLowerCase(), label(account), label(plan).toLowerCase(), label(scope)];
    const id = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    if (!Array.isArray(channels) || !Array.from(channels).every(channel => channelsAllowed.has(channel))) {
      throw new TypeError('Invalid subscription channels');
    }
    if (!time(ttlMs) || ttlMs === 0) throw new RangeError('Subscription TTL must be positive milliseconds');
    const bindings = [...new Set(channels)];
    return this.#transaction(() => {
      const now = Date.now();
      this.#db.prepare(`
        INSERT INTO pools(id, provider, account, plan, scope, channels, ttlMs) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, account, plan, scope) DO UPDATE SET channels = excluded.channels, ttlMs = excluded.ttlMs
      `).run(id, ...identity, JSON.stringify(bindings), ttlMs);
      this.#record(id, now, 'save', {channels: bindings, ttlMs});
      return this.#view(this.#pool(id), now);
    });
  }

  update(id, {source, capturedAt, windows}) {
    id = label(id);
    if (!sources.has(source) || !time(capturedAt)) throw new TypeError('Invalid subscription snapshot source or time');
    const measured = normalizeWindows(windows);
    return this.#transaction(() => {
      const now = Date.now();
      const pool = this.#pool(id);
      if (!pool) throw new RangeError('Subscription pool not found');
      if (capturedAt > now) throw new RangeError('Subscription capture cannot be in the future');
      const previous = pool.snapshot;
      const snapshot = {source, capturedAt, windows: currentWindows(previous?.windows ?? [], measured)};
      if (previous && capturedAt <= previous.capturedAt) {
        if (JSON.stringify(snapshot) === JSON.stringify(previous)) return this.#view(pool, now);
        throw new RangeError('Subscription capture must be newer than the stored snapshot');
      }
      this.#db.prepare('UPDATE pools SET snapshot = ? WHERE id = ?').run(JSON.stringify(snapshot), id);
      pool.snapshot = snapshot;
      this.#record(id, now, 'update', {source, capturedAt, windows: measured});
      const observed = assess(pool, [], now);
      if (observed.status !== 'unknown') {
        // An observation made strictly after task completion can include its usage.
        const released = this.#db.prepare(`
          UPDATE requests SET reconciledAt = ? WHERE poolId = ? AND reconciledAt IS NULL AND finishedAt < ?
          RETURNING requestId
        `).all(capturedAt, id, capturedAt);
        if (released.length) this.#record(id, now, 'reconcile', {
          capturedAt, requestIds: released.map(row => row.requestId),
        });
      }
      return this.#view(pool, now);
    });
  }

  failed(id) {
    id = label(id);
    return this.#transaction(() => {
      const now = Date.now();
      const pool = this.#pool(id);
      if (!pool) throw new RangeError('Subscription pool not found');
      const failedAt = Math.max(now, pool.failedAt ?? 0, pool.snapshot?.capturedAt ?? 0);
      this.#db.prepare('UPDATE pools SET failedAt = ? WHERE id = ?').run(failedAt, id);
      this.#record(id, now, 'failed');
      return this.#view(this.#pool(id), now);
    });
  }

  list() {
    return this.#transaction(() => {
      const now = Date.now();
      return this.#db.prepare('SELECT * FROM pools ORDER BY id').all().map(row => this.#view(poolRow(row), now));
    }, true);
  }

  // Advisory only. reserve() checks the same conditions under its own write lock before dispatch.
  check(request) { return this.#booking(request, true); }
  reserve(request) { return this.#booking(request, false); }

  #booking({id, channel, requestId, units}, checkOnly) {
    id = label(id);
    requestId = label(requestId);
    return this.#transaction(() => {
      const now = Date.now();
      const pool = this.#pool(id);
      if (!pool) return {ok: false, reason: 'pool_not_found'};
      const deny = reason => {
        if (!checkOnly) this.#record(id, now, 'denied', {requestId, channel: channelsAllowed.has(channel) ? channel : null, reason});
        return {ok: false, reason};
      };
      if (this.#db.prepare('SELECT 1 FROM requests WHERE requestId = ?').get(requestId)) {
        return deny('duplicate_request');
      }
      if (!channelsAllowed.has(channel) || !pool.channels.includes(channel)) return deny('channel_not_bound');
      const state = assess(pool, this.#holds(id), now);
      if (state.failed) return deny('query_failed');
      if (state.stale) return deny('stale_snapshot');
      if (state.status === 'unknown') return deny('unknown_quota');
      if (!units || typeof units !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(units)) ||
          Object.keys(units).length !== state.windows.length || state.windows.some(({name}) => !Object.hasOwn(units, name))) {
        return deny('invalid_units');
      }
      const bounds = Object.fromEntries(state.windows.map(window => [window.name, units[window.name]]));
      if (Object.values(bounds).some(value => !quota(value) || value === 0)) return deny('invalid_units');
      if (state.windows.some(({name, available}) => fixed(bounds[name], true) > available)) {
        return deny('insufficient_quota');
      }
      if (checkOnly) return {ok: true};
      const windowUnits = Object.fromEntries(state.windows.map(window => [window.name, window.unit]));
      this.#db.prepare(`
        INSERT INTO requests(requestId, poolId, channel, units, windowUnits, reservedAt) VALUES (?, ?, ?, ?, ?, ?)
      `).run(requestId, id, channel, JSON.stringify(bounds), JSON.stringify(windowUnits), now);
      this.#record(id, now, 'reserve', {requestId, channel, units: bounds, windowUnits});
      return {ok: true};
    }, checkOnly);
  }

  finish(id, requestId) {
    id = label(id);
    requestId = label(requestId);
    return this.#transaction(() => {
      const row = this.#db.prepare('SELECT reservedAt, finishedAt FROM requests WHERE poolId = ? AND requestId = ?')
        .get(id, requestId);
      if (!row) return {ok: false, reason: 'request_not_found'};
      if (row.finishedAt !== null) return {ok: true, finishedAt: row.finishedAt};
      const now = Date.now();
      const finishedAt = Math.max(now, row.reservedAt);
      this.#db.prepare('UPDATE requests SET finishedAt = ? WHERE requestId = ?').run(finishedAt, requestId);
      this.#record(id, now, 'finish', {requestId});
      return {ok: true, finishedAt};
    });
  }

  close() {
    this.#db.close();
  }
}
