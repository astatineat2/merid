import {spawn as spawnProcess} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const CONSOLE_SCRIPT = fileURLToPath(new URL('../../scripts/console.mjs', import.meta.url));
export const CONSOLE_HOSTS = Object.freeze(['claude','codex','dsh','antigravity']);
export const DEFAULT_IDLE_EXIT_SEC = 30 * 60;

// Some hosts (e.g. GUI wrappers that start a fresh `claude` process per message) tear the
// MCP server down after every turn. A console served from inside that process dies with it,
// so the page is left with "Failed to fetch". Run the console as its own detached process
// that exits by itself once the page has been idle for a while.
export function launchDetachedConsole({tab, worktreePath, hostName, idleExitSec=DEFAULT_IDLE_EXIT_SEC, open=true,
  spawn=spawnProcess, execPath=process.execPath, script=CONSOLE_SCRIPT, timeoutMs=20_000}={}) {
  const args = [script, ...(open ? ['--open'] : []), '--announce', '--idle-exit', String(idleExitSec)];
  if (tab) args.push('--tab', tab);
  if (CONSOLE_HOSTS.includes(hostName)) args.push('--host', hostName);
  if (worktreePath) args.push('--worktree', worktreePath);
  let child;
  try {
    child = spawn(execPath, args, {detached:true, stdio:['ignore','pipe','ignore'], windowsHide:true, shell:false});
  } catch { return Promise.resolve({launched:false, reason:'无法启动独立工作台进程'}); }
  return new Promise(resolve => {
    let buf = '', done = false;
    const finish = result => {
      if (done) return; done = true; clearTimeout(timer);
      child.stdout?.removeAllListeners('data'); child.stdout?.destroy();
      child.removeAllListeners?.('exit'); child.on?.('error', ()=>{});
      child.unref?.();
      resolve(result);
    };
    const timer = setTimeout(() => finish({launched:false, reason:'独立工作台启动超时'}), timeoutMs);
    timer.unref?.();
    child.once?.('error', () => finish({launched:false, reason:'无法启动独立工作台进程'}));
    child.once?.('exit', code => finish({launched:false, reason:`独立工作台进程提前退出 (exit ${code})`}));
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      buf += chunk;
      if (buf.length > 64 * 1024) return finish({launched:false, reason:'独立工作台输出异常'});
      for (const line of buf.split('\n')) {
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg?.warpConsole !== 1) continue;
        const origin = typeof msg.origin === 'string' && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(msg.origin) ? msg.origin : null;
        if (!origin) return finish({launched:false, reason:'独立工作台未报告地址'});
        return finish({launched:Boolean(msg.launched), mode:msg.mode ?? null, origin, pid:child.pid, ...(msg.reason?{reason:String(msg.reason)}:{})});
      }
    });
  });
}
