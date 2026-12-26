import {openOnce} from '../core/console-owner.mjs';
import {localConfig,stateHome} from '../adapters/adapter-contract.mjs';
import stamp from '../core/build.json' with {type:'json'};
import {resolve} from 'node:path';
import { launchConsoleWindow } from '../hosts/web-console/launcher.mjs';
import { pathToFileURL } from 'node:url';
import { consoleTabs } from '../hosts/app-console.mjs';
import { createConsoleServer } from '../hosts/web-console/server.mjs';

// Exit on our own once no request has arrived for idleMs (the open page polls every 2s while visible).
export function watchIdle(app, idleMs, {onIdle = () => { setTimeout(() => process.exit(0), 3000).unref?.(); app.stop().catch(()=>{}).finally(()=>process.exit(0)); }, now = Date.now, checkMs = Math.min(60_000, idleMs)} = {}) {
  let last = now();
  app.server.on('request', () => { last = now(); });
  const timer = setInterval(() => { if (now() - last >= idleMs) { clearInterval(timer); onIdle(); } }, checkMs);
  timer.unref?.();
  return {stop: () => clearInterval(timer)};
}

// A trusted host may supply only read callbacks, a list of exact receipt targets
// and an AbortSignal. This capability cannot be selected via CLI or the browser.
export async function startConsole(args = process.argv.slice(2), {launch = launchConsoleWindow, log = console.log, receiptHost, managed=false} = {}) {
  let port = 3847, explicitPort = false, open = false, announce = false, idleExitSec, hostName, tab, worktreePath;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--open') open = true;
    else if (args[i] === '--announce') announce = true;
    else if (idleExitSec === undefined && args[i] === '--idle-exit' && /^\d+$/.test(args[i+1] ?? '') && Number(args[i+1]) > 0) idleExitSec = Number(args[++i]);
    else if (worktreePath === undefined && args[i] === '--worktree' && (args[i+1] ?? '').trim() && !/\p{Cc}/u.test(args[i+1])) worktreePath = args[++i].trim();
    else if (!hostName && args[i] === '--host' && ['claude','codex','dsh','antigravity'].includes(args[i+1])) hostName = args[++i];
    else if (!tab && args[i] === '--tab' && consoleTabs.includes(args[i+1])) tab = args[++i];
    else if (!explicitPort && args[i] === '--port' && /^\d+$/.test(args[i+1] ?? '') && Number(args[i+1]) <= 65535) {
      explicitPort = true; port = Number(args[++i]);
    } else throw Error('用法：node scripts/console.mjs [--port 0–65535] [--open] [--host claude|codex|dsh|antigravity] [--tab pipeline|prompts|monitor|usage] [--worktree 路径] [--idle-exit 秒] [--announce]');
  }
  if(managed&&open&&announce&&idleExitSec&&!receiptHost&&(!explicitPort||port===0)&&process.env.WARP_VERSION_PROBE!=='1'){
    const root=resolve(import.meta.dirname,'..');
    const home=stateHome(await localConfig());
    const app=await openOnce({home,root,hostName,tab,worktreePath,build:stamp.build,
      launch:()=>startConsole(args,{launch,log})});
    if(app.reused)log(JSON.stringify({warpConsole:1,origin:app.url,launched:true,mode:'existing'}));
    return app;
  }
  let app = createConsoleServer({port,hostName,receiptHost});
  try { await app.start(); } catch (e) {
    if (explicitPort || e.code !== 'EADDRINUSE') throw e;
    app = createConsoleServer({port:0,hostName,receiptHost}); await app.start();
  }
  const decorate = url => { if (tab) url.searchParams.set('tab', tab); if (worktreePath) url.searchParams.set('worktreePath', worktreePath); return url; };
  // --announce (used by open_console) reports one JSON line without any credential.
  if (!announce) {
    const manualUrl = new URL(app.url);
    manualUrl.searchParams.set('token', app.issueSessionGrant({ expireBeforeUse: false }));
    log(`本地编排工作台（会话链接，请勿分享）：\n${decorate(manualUrl).href}`);
  }
  let result = null;
  if (open) {
    const oneTime = new URL(app.url);
    if (app.supportsCodeExchange) oneTime.searchParams.set('code', app.issueLaunchCode());
    else oneTime.searchParams.set('token', app.issueSessionGrant());
    result = await launch(decorate(oneTime).href).catch(() => ({launched:false, reason:'无法启动本地窗口'}));
    if (!result.launched && !announce) console.error(result.reason+'，请手动打开上面的链接。');
  }
  if (announce) log(JSON.stringify({warpConsole:1, origin:app.url, launched:Boolean(result?.launched), mode:result?.mode ?? null, ...(result?.reason ? {reason:result.reason} : {})}));
  app.opened=!!result?.launched;
  if (idleExitSec) watchIdle(app, idleExitSec * 1000);
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const app = await startConsole(process.argv.slice(2),{managed:true});
    for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>app.stop().catch(()=>{process.exitCode=1}));
  } catch (e) { console.error(e.message); process.exitCode=1; }
}
