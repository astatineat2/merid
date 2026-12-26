import {spawn as spawnProcess} from 'node:child_process';
import {existsSync} from 'node:fs';
import {win32} from 'node:path';

export function findEdgeBinary({exists=existsSync, env=process.env}={}) {
  for (const key of ['ProgramFiles(x86)','ProgramFiles','LOCALAPPDATA']) {
    if (!env[key] || !win32.isAbsolute(env[key])) continue;
    const binary = win32.join(env[key],'Microsoft','Edge','Application','msedge.exe');
    if (exists(binary)) return binary;
  }
  return null;
}

async function tryLaunch(binary, args, mode, {spawn, settleMs}) {
  try {
    const child = spawn(binary, args, {stdio:'ignore',windowsHide:true,detached:true,shell:false});
    if ('pid' in child && !child.pid) { child.once?.('error',()=>{}); return {launched:false,reason:'无法启动本地窗口'}; }
    const outcome = await new Promise(resolve => {
      let done = false;
      const finish = res => { if (done) return; done = true; clearTimeout(timer); resolve(res); };
      child.once?.('error', () => finish({launched:false,reason:'无法启动本地窗口'}));
      child.once?.('exit', (code, signal) => finish(code === 0 && !signal ? {launched:true,mode} : {launched:false,reason:`窗口启动失败 (${signal ?? `exit ${code}`})`}));
      const timer = setTimeout(() => finish({launched:true,mode}), Math.max(0, settleMs));
      timer.unref?.();
    });
    if (outcome.launched) child.unref?.();
    return outcome;
  } catch { return {launched:false,reason:'无法启动本地窗口'}; }
}

export async function launchConsoleWindow(url, {platform=process.platform, spawn=spawnProcess, exists=existsSync, env=process.env, settleMs=250}={}) {
  const parsed = typeof url === 'string' && !/[\p{Cc}"'\\]/u.test(url) && URL.canParse(url) ? new URL(url) : null;
  if (!parsed || parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.username || parsed.password) {
    throw Error('需要本机 127.0.0.1 HTTP 控制台 URL');
  }
  const edge = platform === 'win32' && findEdgeBinary({exists,env});
  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) return {launched:false,reason:'无图形界面环境'};
  const fallbackBin = {win32:'explorer.exe',darwin:'open',linux:'xdg-open'}[platform];
  if (!edge && !fallbackBin) return {launched:false,reason:'不支持此平台'};
  if (edge) {
    const res = await tryLaunch(edge, ['--app='+url], 'edge_app', {spawn, settleMs});
    if (res.launched || !fallbackBin) return res;
  }
  return tryLaunch(fallbackBin, [url], 'browser', {spawn, settleMs});
}
