import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {atomicJson, readJson, withLock} from './task-store.mjs';

const execFileAsync = promisify(execFile);
const FILE_NAME = 'active-workers.json';
const LOCK_NAME = 'active-workers.lock';
const MAX_HOPS = 32;

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

// An entry is live only while both the worker and the MCP process that registered it are alive: Windows
// reuses PIDs, and a host that tears the MCP process down (e.g. a GUI job object) never unregisters.
// Entries without an owner come from older versions and are treated as stale.
export function workerLive(w, alive = isProcessAlive) {
  return Number.isInteger(w?.pid) && w.pid > 0 && Number.isInteger(w.owner) && w.owner > 0 && alive(w.pid) && alive(w.owner);
}

export async function registerWorkerPid(home, pid, {agent = 'codex', alive = isProcessAlive, owner = process.pid} = {}) {
  if (!home || !Number.isInteger(pid) || pid <= 0) return;
  await withLock(join(home, LOCK_NAME), async () => {
    const raw = await readJson(join(home, FILE_NAME), {workers: []});
    const list = (Array.isArray(raw?.workers) ? raw.workers : []).filter(w => w && w.pid !== pid && workerLive(w, alive));
    list.push({pid, agent, owner, startedAt: Date.now()});
    await atomicJson(join(home, FILE_NAME), {workers: list});
  });
}

export async function unregisterWorkerPid(home, pid) {
  if (!home || !Number.isInteger(pid) || pid <= 0) return;
  await withLock(join(home, LOCK_NAME), async () => {
    const raw = await readJson(join(home, FILE_NAME), {workers: []});
    const list = (Array.isArray(raw?.workers) ? raw.workers : []).filter(w => w && w.pid !== pid);
    await atomicJson(join(home, FILE_NAME), {workers: list});
  });
}

export async function readActiveWorkerPids(home, {alive = isProcessAlive} = {}) {
  if (!home) return [];
  const raw = await readJson(join(home, FILE_NAME), {workers: []});
  return (Array.isArray(raw?.workers) ? raw.workers : []).filter(w => workerLive(w, alive)).map(w => w.pid);
}

export async function getAncestorPids(startPid = process.pid) {
  const seen = new Set();
  if (!Number.isInteger(startPid) || startPid <= 0) return seen;
  if (process.platform === 'linux') {
    let cur = startPid;
    for (let i = 0; i < MAX_HOPS && cur > 1; i++) {
      try {
        const stat = await readFile(`/proc/${cur}/stat`, 'utf8');
        const rest = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
        const ppid = Number(rest[1]);
        if (!Number.isInteger(ppid) || ppid <= 0 || seen.has(ppid)) break;
        seen.add(ppid);
        cur = ppid;
      } catch { break; }
    }
    return seen;
  }
  if (process.platform === 'win32') {
    // 即使沙箱不允许查询 CIM，本进程的直接父 PID 仍可由 Node 提供。
    if(startPid===process.pid&&process.ppid>0)seen.add(process.ppid);
    try {
      const script = [
        '$map=@{};',
        'Get-CimInstance Win32_Process | ForEach-Object { $map[[int]$_.ProcessId]=[int]$_.ParentProcessId };',
        `$cur=${startPid}; $out=@();`,
        `for($i=0;$i -lt ${MAX_HOPS};$i++){ if(-not $map.ContainsKey($cur)){break}; $p=$map[$cur]; if($p -le 0 -or $out -contains $p){break}; $out+=$p; $cur=$p };`,
        '$out -join ","',
      ].join(' ');
      const {stdout} = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {windowsHide: true, timeout: 4000});
      for (const tok of stdout.trim().split(',')) {
        const n = Number(tok);
        if (Number.isInteger(n) && n > 0) seen.add(n);
      }
    } catch { /* best effort on unsupported shells */ }
    return seen;
  }
  try {
    let cur = startPid;
    for (let i = 0; i < MAX_HOPS && cur > 1; i++) {
      const {stdout} = await execFileAsync('ps', ['-o', 'ppid=', '-p', String(cur)], {timeout: 2000});
      const ppid = Number(stdout.trim());
      if (!Number.isInteger(ppid) || ppid <= 0 || seen.has(ppid)) break;
      seen.add(ppid);
      cur = ppid;
    }
  } catch { /* best effort */ }
  return seen;
}

let cachedSelfAncestors = null;

export async function isInsideWarpWorker(home, {env = process.env, pid = process.pid, ppid = process.ppid, ancestors, alive = isProcessAlive} = {}) {
  if (env?.WARP_WORKER === '1') return true;
  const active = await readActiveWorkerPids(home, {alive});
  if (!active.length) return false;
  const activeSet = new Set(active);
  if (Number.isInteger(ppid) && activeSet.has(ppid)) return true;
  let chain;
  if (ancestors) {
    chain = await ancestors(pid);
  } else if (pid === process.pid) {
    chain = (cachedSelfAncestors ??= await getAncestorPids(pid));
  } else {
    chain = await getAncestorPids(pid);
  }
  for (const id of chain) if (activeSet.has(id)) return true;
  return false;
}
