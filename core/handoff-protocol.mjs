import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { types } from 'node:util';

const VERSION = 1;
const identityFields = [
  'bindingId', 'epoch', 'projectRef', 'sessionRef', 'repoRef', 'worktreeRef',
  'taskId', 'runId', 'requestId', 'generation'
];
const factFields = [
  ...identityFields, 'treeHash', 'commit', 'goalRevision', 'issuedAt', 'expiresAt',
  'requirements', 'constraints', 'decisions', 'checks'
];
const packetFields = [...factFields, 'version', 'eventId', 'digest'];
const contextFields = ['expected', 'revision', 'stopped', 'enabled', 'authorized', 'now'];
const checkFields = ['id', 'outcome', 'evidenceRef'];
const outcomes = new Set(['passed', 'failed', 'not_run']);
const idPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const refPattern = /^[0-9a-f]{64}$/;
const gitHashPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const positive = value => Number.isSafeInteger(value) && value > 0;
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const messages = {
  INVALID_HANDOFF: '交接数据格式无效',
  HANDOFF_DISABLED: '只读交接已停用',
  HANDOFF_UNAUTHORIZED: '当前交接未获授权',
  HANDOFF_MISMATCH: '交接与宿主核实的来源不一致',
  HANDOFF_CONFLICT: '同一交接事件的内容已变更',
  HANDOFF_EXPIRED: '首次收到的交接已过期',
  HANDOFF_FUTURE: '首次收到的交接尚未生效',
  HANDOFF_STORAGE: '交接收件账本不可用'
};

class HandoffError extends Error {
  constructor(code) {
    super(messages[code]);
    this.code = code;
  }
}

function requireValid(condition) {
  if (!condition) throw new HandoffError('INVALID_HANDOFF');
}

function ownValue(object, key) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  requireValid(descriptor?.enumerable && Object.hasOwn(descriptor, 'value'));
  return descriptor.value;
}

// Accept only JSON data properties and copy them before calculating any hashes.
function readRecord(value, fields, optional) {
  requireValid(value !== null && typeof value === 'object' && !types.isProxy(value));
  const prototype = Object.getPrototypeOf(value);
  requireValid(prototype === Object.prototype || prototype === null);
  const keys = Reflect.ownKeys(value);
  requireValid(keys.every(key => fields.includes(key) || (optional !== undefined && key === optional)));
  const result = Object.fromEntries(fields.map(key => [key, ownValue(value, key)]));
  if (optional !== undefined && Object.hasOwn(value, optional)) result[optional] = ownValue(value, optional);
  return result;
}

function readList(value, convert) {
  requireValid(!types.isProxy(value) && Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype);
  requireValid(Reflect.ownKeys(value).length === value.length + 1);
  return Array.from({ length: value.length }, (_, index) => convert(ownValue(value, String(index))));
}

function refs(value) {
  const values = readList(value, value => {
    requireValid(matches(value, refPattern));
    return value;
  });
  requireValid(new Set(values).size === values.length);
  return values.sort();
}

export function makeHandoff(fact) {
  const body = readRecord(fact, factFields);
  for (const key of ['bindingId', 'taskId', 'runId', 'requestId'])
    requireValid(matches(body[key], idPattern));
  for (const key of ['projectRef', 'sessionRef', 'repoRef', 'worktreeRef'])
    requireValid(matches(body[key], refPattern));
  for (const key of ['epoch', 'generation', 'goalRevision', 'issuedAt', 'expiresAt'])
    requireValid(positive(body[key]));
  requireValid(body.expiresAt > body.issuedAt);
  requireValid(matches(body.treeHash, gitHashPattern) && matches(body.commit, gitHashPattern));

  for (const key of ['requirements', 'constraints', 'decisions']) body[key] = refs(body[key]);
  const checks = readList(body.checks, check => {
    const row = readRecord(check, checkFields);
    requireValid(matches(row.id, idPattern) && outcomes.has(row.outcome) && matches(row.evidenceRef, refPattern));
    return row;
  });
  requireValid(new Set(checks.map(row => row.id)).size === checks.length);
  body.checks = checks.sort((a, b) => a.id < b.id ? -1 : Number(a.id > b.id));

  // A changed artifact or verdict for the same execution must still collide here.
  const eventId = digest(['warp-handoff-event', VERSION, ...identityFields.map(key => body[key])]);
  const packet = { ...body, version: VERSION, eventId };
  return { ...packet, digest: digest(['warp-handoff-packet', packet]) };
}

function verifyPacket(value) {
  const { version, digest, eventId, ...fact } = readRecord(value, packetFields);
  requireValid(version === VERSION);
  const canonical = makeHandoff(fact);
  requireValid(digest === canonical.digest && eventId === canonical.eventId);
  return canonical;
}

function selectDecision(packet, context, required) {
  if (context.stopped) return 'stopped_archive';
  if (packet.goalRevision !== context.revision) return 'stale_archive';
  const checks = new Map(packet.checks.map(row => [row.id, row.outcome]));
  if (required.length === 0 || packet.checks.some(row => row.outcome === 'failed') ||
    !required.every(id => checks.get(id) === 'passed')) return 'insufficient';
  return 'suggest_review';
}

function receiveInTransaction(home, receive) {
  try {
    const directory = join(home, 'handoff-protocol');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(directory, 'receipts-v1.sqlite3'), { timeout: 10000 });
    try {
      db.exec(
        'BEGIN IMMEDIATE;' +
        'CREATE TABLE IF NOT EXISTS receipts (' +
        'event_id TEXT NOT NULL PRIMARY KEY, packet TEXT NOT NULL, decision TEXT NOT NULL ' +
        "CHECK (decision IN ('suggest_review','stopped_archive','stale_archive','insufficient'))) STRICT;"
      );
      const result = receive(db);
      db.exec('COMMIT');
      return result;
    } finally {
      // Closing rolls back any uncommitted work, including first-time table creation.
      db.close();
    }
  } catch (error) {
    if (error instanceof HandoffError) throw error;
    throw new HandoffError('HANDOFF_STORAGE');
  }
}

export function receiveHandoff(home, packet, context) {
  return receive(home, packet, context, null);
}

// Local opt-in only. Persist the destination set with the FIRST receipt. A later
// sync can retry a missing acknowledgement but cannot upgrade a read-only receipt.
export function receiveLinkedHandoff(home, packet, context, targets) {
  const selected = readList(targets, target => {
    requireValid(target === 'goal' || target === 'session');
    return target;
  });
  requireValid(selected.length > 0 && new Set(selected).size === selected.length);
  return receive(home, packet, context, selected);
}

function receive(home, packet, context, targets) {
  const local = readRecord(context, contextFields, 'required');
  if (local.enabled === false) throw new HandoffError('HANDOFF_DISABLED');
  if (local.authorized === false) throw new HandoffError('HANDOFF_UNAUTHORIZED');
  requireValid(local.enabled === true && local.authorized === true && typeof local.stopped === 'boolean');
  requireValid(positive(local.revision) && Number.isFinite(local.now));
  requireValid(typeof home === 'string' && home.trim().length > 0 && !home.includes('\0'));
  const required = local.required === undefined ? [] : readList(local.required, id => {
    requireValid(matches(id, idPattern));
    return id;
  });
  const expected = verifyPacket(local.expected);
  const canonical = verifyPacket(packet);
  const serialized = JSON.stringify(canonical);
  if (serialized !== JSON.stringify(expected)) throw new HandoffError('HANDOFF_MISMATCH');

  const { eventId, digest } = canonical;
  return receiveInTransaction(home, db => {
    function result(receipt, decision) {
      if (!targets) return receipt;
      const allowed = !local.stopped && local.revision === canonical.goalRevision &&
        canonical.issuedAt <= local.now && local.now < canonical.expiresAt &&
        ['suggest_review', 'insufficient'].includes(decision);
      if (!allowed) return { receipt, targets: [] };
      db.exec("CREATE TABLE IF NOT EXISTS link_targets (event_id TEXT NOT NULL, target TEXT NOT NULL," +
        " PRIMARY KEY(event_id,target), FOREIGN KEY(event_id) REFERENCES receipts(event_id)) STRICT");
      if (!receipt.replayed) {
        const insert = db.prepare('INSERT INTO link_targets (event_id,target) VALUES (?,?)');
        for (const target of targets) insert.run(eventId, target);
      }
      const rows = db.prepare('SELECT target FROM link_targets WHERE event_id=?').all(eventId);
      return { receipt, targets: targets.filter(t => rows.some(row => row.target === t)) };
    }
    const old = db.prepare('SELECT packet, decision FROM receipts WHERE event_id = ?').get(eventId);
    if (old) {
      if (old.packet !== serialized) throw new HandoffError('HANDOFF_CONFLICT');
      const receipt = { eventId, digest, decision: old.decision, replayed: false };
      return result({ eventId, digest, decision: 'receipt_only', replayed: true, receipt }, old.decision);
    }
    if (canonical.issuedAt > local.now) throw new HandoffError('HANDOFF_FUTURE');
    if (canonical.expiresAt <= local.now) throw new HandoffError('HANDOFF_EXPIRED');
    const decision = selectDecision(canonical, local, required);
    db.prepare('INSERT INTO receipts (event_id, packet, decision) VALUES (?, ?, ?)').run(eventId, serialized, decision);
    return result({ eventId, digest, decision, replayed: false }, decision);
  });
}
