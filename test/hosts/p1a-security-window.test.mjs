import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {createMcpRuntime, handleJsonRpc} from '../../hosts/mcp-server.mjs';
import {createConsoleServer} from '../../hosts/web-console/server.mjs';
import {planHostSetup, applyHostSetup} from '../../core/host-installer.mjs';

async function fixture(t, options={}) {
  const home = await mkdtemp(join(tmpdir(),'warp-p1a-'));
  const rt = await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home},...options});
  t.after(async()=>{await rt.closeConsole?.(); await rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50})});
  const rpc = async(method,params)=>(await handleJsonRpc(rt,{jsonrpc:'2.0',id:1,method,params})).result;
  return {rt,rpc};
}

test('named CLI hosts cannot list or invoke panel tools; UI hosts keep all eight',async t=>{
  const {rpc,rt}=await fixture(t);
  for(const name of ['claude-code','codex-mcp-client','codex','dsh','deepseek']) {
    await rpc('initialize',{clientInfo:{name},capabilities:{}});
    const names=(await rpc('tools/list')).tools.map(tool=>tool.name);
    assert.equal(names.length,6); assert.ok(names.includes('open_console'));
    for(const tool of ['app_console_state','app_console_action']) {
      assert.ok(!names.includes(tool)); await assert.rejects(rt.callTool(tool),/已拒绝访问面板专属操作/);
      assert.equal((await rpc('tools/call',{name:tool})).isError,true);
    }
  }
  for(const params of [{},{clientInfo:{name:'antigravity'}},
    ...[{extensions:{'io.modelcontextprotocol/ui':{mimeTypes:['text/html;profile=mcp-app']}}},{experimental:{'io.modelcontextprotocol/ui':{mimeTypes:['text/html;profile=mcp-app']}}},{ui:true}].map(capabilities=>({clientInfo:{name:'codex-desktop'},capabilities}))]) {
    await rpc('initialize',params); assert.equal((await rpc('tools/list')).tools.length,8);
  }
  for(const params of [{clientInfo:{name:'codex-desktop'},capabilities:{roots:{}}},
    {clientInfo:{name:'codex'},capabilities:{extensions:{'io.modelcontextprotocol/ui':{}}}},
    {clientInfo:{name:'codex'},capabilities:{extensions:{'io.modelcontextprotocol/ui':{mimeTypes:['text/plain']}}}}]) {
    await rpc('initialize',params); assert.equal((await rpc('tools/list')).tools.length,6);
  }
});

test('concurrent open_console calls share one live server, exchange independent one-time codes without cookie collision, and never return credentials',async t=>{
  const urls=[];
  const {rpc,rt}=await fixture(t,{openWindow:url=>{urls.push(new URL(url));if(urls.length===3)throw Error(url);return {launched:true,mode:'edge_app'}}});
  await rpc('initialize',{clientInfo:{name:'claude-code'}});
  const [data,reply]=await Promise.all([rt.callTool('open_console',{tab:'monitor',worktreePath:'D:/repo/demo'}),rpc('tools/call',{name:'open_console'})]);
  assert.equal(urls.length,2); assert.equal(urls[0].origin,urls[1].origin);
  const url=urls.find(u=>u.searchParams.get('tab')==='monitor'), otherUrl=urls.find(u=>u!==url);
  const code=url.searchParams.get('code'), otherCode=otherUrl.searchParams.get('code');
  assert.equal(url.hostname,'127.0.0.1'); assert.match(code,/^[a-f0-9]{48}$/); assert.notEqual(code,otherCode);
  assert.equal(url.searchParams.get('token'),null);
  assert.equal(url.searchParams.get('worktreePath'),'D:/repo/demo');
  // Both tabs load HTML concurrently (and can reload before exchange completes)
  const [first,second,retry]=await Promise.all([fetch(url),fetch(otherUrl),fetch(url)]);
  assert.equal(first.status,200); assert.equal(second.status,200); assert.equal(retry.status,200);
  assert.equal(first.headers.get('referrer-policy'),'same-origin');
  // Exchange requires JSON body {code} (cookie alone is never enough) and both concurrent tabs succeed independently
  const cookie=first.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(url.origin+'/api/auth/exchange',{method:'POST',headers:{Origin:url.origin,'X-Warp-Exchange':'1','Content-Type':'application/json',Cookie:cookie},body:'{}'})).status,401);
  const [ex1,ex2]=await Promise.all([
    fetch(url.origin+'/api/auth/exchange',{method:'POST',headers:{Origin:url.origin,'X-Warp-Exchange':'1','Content-Type':'application/json'},body:JSON.stringify({code})}),
    fetch(url.origin+'/api/auth/exchange',{method:'POST',headers:{Origin:url.origin,'X-Warp-Exchange':'1','Content-Type':'application/json'},body:JSON.stringify({code:otherCode})}),
  ]);
  assert.equal(ex1.status,200); assert.equal(ex2.status,200);
  const {grant}=await ex1.json(); const {grant:grant2}=await ex2.json();
  assert.match(grant,/^[a-f0-9]{48}$/); assert.notEqual(grant,code); assert.notEqual(grant,grant2);
  // Once exchanged, neither GET ?code= nor POST /api/auth/exchange accepts the consumed code
  assert.equal((await fetch(url)).status,401);
  assert.equal((await fetch(url.origin+'/api/auth/exchange',{method:'POST',headers:{Origin:url.origin,'X-Warp-Exchange':'1','Content-Type':'application/json'},body:JSON.stringify({code})})).status,401);
  assert.equal((await fetch(url.origin+'/api/state',{headers:{Authorization:['Bearer',grant].join(' ')}})).status,200);
  // Revoking one tab's session grant does not affect another tab's grant
  assert.equal((await fetch(url.origin+'/api/auth/revoke',{method:'POST',headers:{Authorization:['Bearer',grant].join(' ')}})).status,200);
  assert.equal((await fetch(url.origin+'/api/state',{headers:{Authorization:['Bearer',grant].join(' ')}})).status,401);
  assert.equal((await fetch(url.origin+'/api/state',{headers:{Authorization:['Bearer',grant2].join(' ')}})).status,200);
  assert.equal(data.mode,'web_window'); assert.equal(data.opened,true); assert.equal(data.windowMode,'edge_app');
  assert.equal(new URL(data.origin).origin,url.origin); assert.equal(data.tab,'monitor'); assert.equal(data.worktreePath,'D:/repo/demo');
  assert.match(data.manualCommand,/^node ".*scripts[\\/]console\.mjs" --open --tab monitor$/);
  assert.match(reply.content[0].text,/已请求在本地独立窗口打开.*scripts[\\/]console\.mjs/);
  assert.doesNotMatch(JSON.stringify([data,reply]),new RegExp(`${code}|${grant}|token`,'i'));
  const failed=await rpc('tools/call',{name:'open_console'}); assert.equal(failed.structuredContent.opened,false);
  assert.match(failed.structuredContent.note,/scripts[\\/]console\.mjs/);
  assert.doesNotMatch(JSON.stringify(failed),new RegExp(`${code}|${grant}|token`,'i'));
  await rt.closeConsole(); await assert.rejects(fetch(url));
});

test('per-port page cookie refreshes HTML without granting API access; API stays Bearer-only',async t=>{
  const {rt}=await fixture(t); const srv=createConsoleServer({runtime:rt}); await srv.start(); t.after(()=>srv.stop());
  const port=new URL(srv.url).port;
  const get=(path='',headers={})=>fetch(srv.url+path,{headers});
  const first=await get('?token='+srv.token); assert.equal(first.status,200);
  const cookie=first.headers.get('set-cookie');
  assert.match(cookie,new RegExp(`^warp_page_${port}=[a-f0-9]{48}; HttpOnly; SameSite=Strict; Path=/$`));
  const Cookie='other=value; '+cookie.split(';')[0];
  const refreshed=await get('',{Cookie}); assert.equal(refreshed.status,200);
  const html=await refreshed.text(); assert.match(html,/sessionStorage/i);
  assert.ok(!html.includes(srv.token) && !html.includes(cookie.split(';')[0].split('=')[1]));
  for(const path of ['?token=','?token=wrong']) assert.equal((await get(path,{Cookie})).status,401);
  // Page cookie NEVER authorizes API endpoints (eliminates cross-port loopback API credential leakage)
  for (const headers of [{Cookie},{Cookie,'X-WARP-Client':'web-console'}]) {
    assert.equal((await get('api/state',headers)).status,401);
  }
  assert.equal((await get('api/state?token='+srv.token)).status,401);
  assert.equal((await get('api/state',{Authorization:`Bearer ${srv.token}`})).status,200);
  assert.equal((await get('api/state',{Authorization:`Bearer ${srv.token}`,Origin:'http://localhost'})).status,403);
  const other=createConsoleServer({runtime:rt,token:srv.token}); await other.start(); t.after(()=>other.stop());
  const otherFirst=await fetch(other.url+'?token='+other.token);
  const otherCookie=otherFirst.headers.get('set-cookie').split(';')[0];
  assert.notEqual(otherCookie.split('=')[0], cookie.split('=')[0]);
  assert.equal((await fetch(other.url,{headers:{Cookie}})).status,401);
  assert.equal((await get('',{Cookie:otherCookie+'; '+cookie.split(';')[0]})).status,200);
});

test('window launcher selects platform commands without a shell, catches early exit, and rejects non-loopback URLs',async()=>{
  const {launchConsoleWindow}=await import('../../hosts/web-console/launcher.mjs');
  const calls=[]; let unrefs=0;
  const makeChild=(exitCode=null)=>{const c=new EventEmitter(); c.pid=123; c.unref=()=>unrefs++; if(exitCode!==null)queueMicrotask(()=>c.emit('exit',exitCode)); return c;};
  const opts={platform:'win32',env:{ProgramFiles:'C:\\PF'},exists:()=>true,settleMs:5,spawn:(...args)=>{calls.push(args);return makeChild()}};
  const url='http://127.0.0.1:1234/?token=test';
  assert.equal((await launchConsoleWindow(url,opts)).mode,'edge_app');
  assert.deepEqual(calls[0],['C:\\PF\\Microsoft\\Edge\\Application\\msedge.exe',['--app='+url],{stdio:'ignore',windowsHide:true,detached:true,shell:false}]);
  assert.equal(unrefs,1);
  assert.equal((await launchConsoleWindow(url,{...opts,spawn:()=>makeChild(1)})).launched,false);
  // If Edge fails on win32, fall back to explorer.exe
  const fbCalls=[];
  const fbRes=await launchConsoleWindow(url,{...opts,spawn:(bin,args)=>{fbCalls.push(bin);return fbCalls.length===1?makeChild(1):makeChild(0)}});
  assert.deepEqual(fbRes,{launched:true,mode:'browser'});
  assert.deepEqual(fbCalls,['C:\\PF\\Microsoft\\Edge\\Application\\msedge.exe','explorer.exe']);
  for(const [platform,bin] of [['win32','explorer.exe'],['darwin','open'],['linux','xdg-open']]) {
    assert.equal((await launchConsoleWindow(url,{...opts,platform,env:{DISPLAY:':0'},exists:()=>false})).mode,'browser');
    assert.deepEqual(calls.at(-1).slice(0,2),[bin,[url]]); assert.equal(calls.at(-1)[2].shell,false);
  }
  assert.deepEqual(await launchConsoleWindow(url,{...opts,platform:'linux'}),{launched:false,reason:'无图形界面环境'});
  assert.equal((await launchConsoleWindow('http://127.0.0.1/?code=abc',opts)).mode,'edge_app');
  for(const bad of ['https://127.0.0.1:1234/','http://localhost:1234/','http://127.0.0.1:1234@example.com/',url+'\n',url+'"'])
    await assert.rejects(async()=>launchConsoleWindow(bad,opts));
});

test('Claude command installs into the selected Claude directory and is removed only when owned',async t=>{
  const homeDir=await mkdtemp(join(tmpdir(),'warp-command-')); t.after(()=>rm(homeDir,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const opts={hosts:'claude',homeDir,claudeDir:join(homeDir,'custom'),locate:async()=>({available:false})};
  const step=async uninstall=>(await planHostSetup({...opts,uninstall})).filter(s=>s.component==='command');
  const install=await step(false); assert.equal(install.length,2);
  assert.deepEqual(install.map(item=>join(item.target)).sort(),['merid.md','warp.md'].map(name=>join(opts.claudeDir,'commands',name)));
  await applyHostSetup(install,{dryRun:false}); assert.match(await readFile(install[0].target,'utf8'),/mcp__codex-dual-bridge__open_console/);
  assert.equal((await step(false))[0].status,'skip');
  const command=await readFile(install[0].target,'utf8'); await writeFile(install[0].target,'my command');
  assert.equal((await step(true))[0].status,'skip'); await writeFile(install[0].target,command);
  await applyHostSetup(await step(true),{dryRun:false}); await assert.rejects(readFile(install[0].target),{code:'ENOENT'});
});
