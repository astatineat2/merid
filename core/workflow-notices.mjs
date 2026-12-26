import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { redact } from './redactor.mjs';
import { atomicJson, readJson, withLock } from './task-store.mjs';

const kinds = new Set(['log', 'stage', 'blocked', 'budget', 'decision', 'completed']);
const maxLogs = 100;
const maxNotices = 200;
const maxEvents = 2048;
const maxIdentifierLength = 1024;
const maxMessageLength = 2048;

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function projectFile(home, projectKey) {
  if (typeof projectKey !== 'string' || projectKey.length === 0) {
    throw new TypeError('projectKey must be a nonempty string');
  }
  return join(home, 'workflow-notices', digest(projectKey) + '.json');
}

function load(path) {
  return readJson(path, { items: [], events: [], muted: false });
}

function publicItem({ group, ...item }) {
  return item;
}

function listing({ items, muted }) {
  return {
    items: items.map(publicItem),
    unread: items.filter(item => !item.read).length,
    muted,
  };
}

export async function readNotices(home, projectKey) {
  return listing(await load(projectFile(home, projectKey)));
}

export async function updateNotices(home, projectKey, { readIds = [], muted } = {}) {
  if (!Array.isArray(readIds) || Array.from(readIds).some(id => typeof id !== 'string')) {
    throw new TypeError('readIds must be an array of strings');
  }
  if (muted !== undefined && typeof muted !== 'boolean') {
    throw new TypeError('muted must be a boolean');
  }
  const path = projectFile(home, projectKey);
  const ids = new Set(readIds);
  return withLock(path + '.lock', async () => {
    const state = await load(path);
    let changed = muted !== undefined && state.muted !== muted;
    if (changed) state.muted = muted;
    for (const item of state.items) {
      if (!item.read && ids.has(item.id)) {
        item.read = true;
        changed = true;
      }
    }
    if (changed) await atomicJson(path, state);
    return listing(state);
  });
}

// Deduplication covers the most recent maxEvents accepted IDs per project.
// Delivery is best effort after commit. A successful push never marks an item read.
export async function recordNotice(home, { projectKey, runId, nodeId, kind, message, eventId }, push) {
  const path = projectFile(home, projectKey);
  if (typeof runId !== 'string' || runId.length > maxIdentifierLength) {
    throw new TypeError('runId must be a string of at most 1024 characters');
  }
  if (nodeId !== null && (typeof nodeId !== 'string' || nodeId.length > maxIdentifierLength)) {
    throw new TypeError('nodeId must be null or a string of at most 1024 characters');
  }
  if (!kinds.has(kind)) throw new TypeError('Unknown notice kind');
  if (typeof message !== 'string') throw new TypeError('message must be a string');
  if (typeof eventId !== 'string' || eventId.length === 0) {
    throw new TypeError('eventId must be a nonempty string');
  }

  const event = digest(eventId);
  const safeMessage = redact(message);
  const isLog = kind === 'log';
  const group = isLog ? null : digest([runId, nodeId, kind, safeMessage]);
  const result = await withLock(path + '.lock', async () => {
    const state = await load(path);
    const seen = state.events.find(entry => entry.event === event);
    if (seen) {
      const existing = state.items.find(item => item.id === seen.id);
      return { item: existing ? publicItem(existing) : null, pushStatus: 'duplicate' };
    }

    const index = isLog ? -1 : state.items.findIndex(item => item.group === group);
    const previous = index === -1 ? null : state.items.splice(index, 1)[0];
    const item = {
      id: previous?.id ?? randomUUID(),
      runId,
      nodeId,
      kind,
      message: safeMessage.slice(0, maxMessageLength),
      at: Math.max(Date.now(), previous?.at ?? 0, state.items[0]?.at ?? 0),
      read: isLog,
      count: (previous?.count ?? 0) + 1,
      group,
    };
    state.items.unshift(item);
    let logs = 0;
    let notices = 0;
    state.items = state.items.filter(entry =>
      entry.kind === 'log' ? ++logs <= maxLogs : ++notices <= maxNotices);
    state.events.unshift({ event, id: item.id });
    state.events.length = Math.min(state.events.length, maxEvents);
    await atomicJson(path, state);
    const pushStatus = isLog ? 'log' : previous ? 'merged' : state.muted ? 'muted' : 'pending';
    return { item: publicItem(item), pushStatus };
  });

  if (result.pushStatus !== 'pending') return result;
  if (typeof push !== 'function') return { ...result, pushStatus: 'unavailable' };
  try {
    const priority = kind === 'stage' ? 'stage' : 'important';
    const accepted = await push({ ...result.item, projectKey, priority });
    return { ...result, pushStatus: accepted === false ? 'unavailable' : 'sent' };
  } catch {
    return { ...result, pushStatus: 'failed' };
  }
}
