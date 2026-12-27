import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { apply as applyPlugin, createWarpConsole as apply, name, inject, experimental } from '../../hosts/dsh-plugin/server.mjs';
import { createConsoleServer } from '../../hosts/web-console/server.mjs';

function loadClassicClient() {
  const src = readFileSync(new URL('../../hosts/dsh-plugin/client.js', import.meta.url), 'utf8');
  let mod;
  const ctx = { URL, Object, Error, Boolean, window: { __ModuleLoader__: { load(spec) { mod = spec.factory(); } } } };
  new Script(src).runInNewContext(ctx);
  return mod;
}
const { mountWarpFloat, isSafeLocalConsoleUrl } = loadClassicClient();

test('lazy launch reuses one real server, scopes framing to DSH, exchanges codes exactly once and stops on dispose',async t=>{
  const entries=[], routes=new Map(); let hook, count=0;
  const token='secret-for-test';
  const admit=()=>({peer:{principal:{kind:'owner'}}});
  const plugin=apply({console:{addEntry:p=>entries.push(p)},connection:{admit},server:{get:()=>{},post:(p,h)=>routes.set(p,h)},on:(event,h)=>{assert.equal(event,'dispose');hook=h;}},
    {createServer:()=>{count++;return createConsoleServer({runtime:{},token});}});
  t.after(()=>plugin.dispose()); assert.deepEqual([name,experimental,inject],['warp-console',true,[]]);
  assert.equal(count,0); assert.equal(plugin.mode,'float_drawer'); assert.match(entries[0],/[\\/]client\.js$/);
  const origin='http://127.0.0.1:7777', ctx={req:{headers:{origin,host:'127.0.0.1:7777'},socket:{remoteAddress:'127.0.0.1'}}};
  const route=routes.get('/warp-console/launch');
  await assert.rejects(route({req:{headers:{host:'127.0.0.1:7777',origin:'https://evil.test'}}})); assert.equal(count,0);
  const [a,b]=await Promise.all([route(ctx),plugin.launch()]);
  assert.equal(count,1); assert.deepEqual(a,ctx.body); assert.deepEqual(Object.keys(a),['url']);
  const u=new URL(a.url); assert.deepEqual([...u.searchParams.keys()],['code']); assert.notEqual(u.searchParams.get('code'),new URL(b.url).searchParams.get('code')); assert.ok(!a.url.includes(token));
  const frame=await fetch(u); assert.equal(frame.status,200); assert.ok(frame.headers.get('content-security-policy').includes('frame-ancestors '+origin+';'));
  assert.match((await fetch(b.url)).headers.get('content-security-policy'),/frame-ancestors 'none'/);
  const exchange=()=>fetch(u.origin+'/api/auth/exchange',{method:'POST',headers:{Origin:u.origin,'Content-Type':'application/json','X-Warp-Exchange':'1'},body:JSON.stringify({code:u.searchParams.get('code')})});
  assert.equal((await exchange()).status,200); assert.equal((await exchange()).status,401);
  await hook(); await assert.rejects(fetch(u)); await assert.rejects(plugin.launch());
});

test('fallback helper, disabled toggle and disposal during startup',async()=>{
  let stopped=0, release; const url='http://127.0.0.1:8765/';
  const api=apply(undefined,{createServer:()=>({url, start:()=>new Promise(r=>{release=r;}), stop:()=>{stopped++;},issueLaunchCode:()=> 'once'})});
  assert.equal(api.mode,'fallback_window'); const pending=api.launch();
  while(!release) await new Promise(r=>setImmediate(r));
  const done=api.dispose(); release(url); await assert.rejects(pending); await done; await api.dispose(); assert.equal(stopped,1);
  const postOnly=apply({console:{addEntry:()=>assert.fail('no drawer without GET probe')},connection:{admit:()=>({})},server:{post:()=>assert.fail()}},{});
  assert.equal(postOnly.mode,'fallback_window'); assert.deepEqual(postOnly.missing,['server.get']); await postOnly.dispose();
  const disabled=apply({console:{addEntry:()=>assert.fail()},server:{post:()=>assert.fail()}},{enabled:false});
  assert.equal(disabled.enabled,false); await assert.rejects(disabled.launch()); await disabled.dispose();
  // The real Cordis entry must return nothing (a plain object throws "Invalid effect" in DSH 0.2.2).
  let cleanup; assert.equal(applyPlugin({effect(fn){cleanup=fn();}},{enabled:false}),undefined); assert.equal(typeof cleanup,'function'); cleanup();
});

test('client uses safe DOM APIs and checks absolute HTTP loopback URLs',async()=>{
  const src=await readFile(new URL('../../hosts/dsh-plugin/client.js',import.meta.url),'utf8');
  assert.doesNotMatch(src,/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|\bexport\b|\bimport\b/);
  assert.doesNotThrow(()=>new Script(src));
  for(const url of ['http://127.0.0.1:8765/?code=abc','http://localhost:80/']) assert.equal(isSafeLocalConsoleUrl(url),true);
  for(const url of ['https://evil.com','javascript:alert(1)','http://127.0.0.1.evil.com','/local','http://evil@localhost']) assert.equal(isSafeLocalConsoleUrl(url),false);
});

test('drawer validates before navigation, ignores late results after close and obtains a new external code',async()=>{
  const elements=[];
  const doc={createElement(tag){
    const el={tag,style:{},events:{},attrs:{},children:[],append(...nodes){this.children.push(...nodes);},
      setAttribute(k,v){this.attrs[k]=v;},removeAttribute(k){delete this[k];},remove(){this.removed=true;},
      addEventListener(k,v){this.events[k]=v;}};
    elements.push(el); return el;
  }};
  doc.body=doc.createElement('body');
  const calls=[],external=[]; let respond;
  const ui=mountWarpFloat({doc,fetchImpl:(path,options)=>{calls.push([path,options]); return new Promise(r=>{respond=url=>r({ok:true,json:async()=>({url})});});},openExternal:url=>external.push(url)});
  const el=tag=>elements.find(e=>e.tag===tag), frame=el('iframe'), panel=el('section'), status=el('p');
  const button=elements.find(e=>e.textContent==='独立窗口'), url='http://127.0.0.1:8765/?code=abc';
  assert.equal(ui.container.id,'warp-dsh-float'); assert.equal(panel.hidden,true); assert.deepEqual(calls,[]);
  assert.ok(elements.some(element=>element.textContent==='经纬 · Merid'));
  assert.equal(frame.attrs.sandbox,'allow-scripts allow-same-origin allow-forms');
  let opened=ui.open(); respond('http://evil.test/'); await opened;
  assert.equal(frame.src,undefined); assert.match(status.textContent,/独立窗口/); assert.ok(!button.disabled);
  let another=ui.open(); ui.close(); respond(url); await another; assert.equal(frame.src,undefined);
  opened=ui.open(); respond(url); await opened; assert.equal(frame.src,url); assert.equal(panel.hidden,false);
  const separate=button.events.click(); respond(url+'2'); await separate; assert.deepEqual(external,[url+'2']);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)),Array.from({length:4},()=>['/warp-console/launch',{method:'POST',headers:{'X-Warp-Dsh-Client':'1'}}]));
  ui.unmount(); assert.equal(ui.container.removed,true); assert.equal(frame.src,undefined);
});

test('fallback helper returns a fresh code, rejects missing codes or bearer substitution',async()=>{
  let code = 'ticket';
  const api=apply({}, {createServer:()=>({start:()=> 'http://127.0.0.1:9000/?token=secret',
    issueLaunchCode:()=>code,token:'secret',stop(){}})});
  try {
    assert.deepEqual(await api.launch(),{url:'http://127.0.0.1:9000/?code=ticket'});
    for (code of [undefined,'','secret']) await assert.rejects(api.launch());
  } finally { await api.dispose(); }
});

test('DSH manifest, Cordis Proxy, connection.admit owner auth, Desktop preferExternal & 127.0.0.1 iframe',async()=>{
  const pkg=JSON.parse(await readFile(new URL('../../hosts/dsh-plugin/package.json',import.meta.url),'utf8'));
  assert.equal(pkg.exports['./client'],'./client.js');
  assert.equal(pkg.dsh?.client?.platform,'web');
  let reg, admitResult={peer:{principal:{kind:'owner'}}};
  const cleanups=[];
  const noAuth=apply({webServer:{register(){assert.fail('must not register unauthenticated route');}},effect(fn){const c=fn();if(typeof c==='function')cleanups.push(c);}},{});
  assert.equal(noAuth.mode,'fallback_window');
  const strictCtx=new Proxy({effect(fn){const c=fn();if(typeof c==='function')cleanups.push(c);},get(k){return k==='webServer'?{register(r){reg=r;}}:k==='connection'?{admit:()=>admitResult}:undefined;}},{
    get(target,prop){if(!(prop in target))throw Error('undeclared service '+String(prop));return target[prop];}
  });
  const api=apply(strictCtx,{});
  try {
    assert.equal(api.mode,'float_drawer');
    assert.equal(reg.kind,'exact'); assert.equal(reg.path,'/warp-console/launch');
    assert.ok(cleanups.length>=1);
    let status,body;
    const call=req=>reg.handler(req,{writeHead(s){status=s;},end(b){body=JSON.parse(b);}});
    admitResult={rejection:401};
    await call({method:'POST',headers:{origin:'http://localhost:5140',host:'localhost:5140'},socket:{remoteAddress:'127.0.0.1'}});
    assert.equal(status,401);
    admitResult={peer:{principal:{kind:'guest'}}};
    await call({method:'POST',headers:{origin:'http://localhost:5140',host:'localhost:5140'},socket:{remoteAddress:'127.0.0.1'}});
    assert.equal(status,403);
    admitResult={peer:{principal:{kind:'owner'}}};
    await call({method:'POST',headers:{origin:'http://127.0.0.1:5140',host:'127.0.0.1:5140'},socket:{remoteAddress:'127.0.0.1'}});
    assert.equal(status,200); assert.equal(body.preferExternal,undefined);
    const u=new URL(body.url); assert.equal(u.hostname,'127.0.0.1');
    const page=await fetch(body.url); assert.equal(page.status,200);
    const cookie=page.headers.get('set-cookie').split(';')[0];
    const ex=await fetch(`${u.origin}/api/auth/exchange`,{method:'POST',headers:{'Content-Type':'application/json','X-Warp-Exchange':'1',Origin:u.origin,Cookie:cookie},body:JSON.stringify({code:u.searchParams.get('code')})});
    assert.equal(ex.status,200);
    await call({method:'POST',headers:{origin:'http://localhost:5140',host:'localhost:5140'},socket:{remoteAddress:'127.0.0.1'}});
    assert.equal(status,200); assert.equal(body.preferExternal,true); assert.equal(new URL(body.url).hostname,'127.0.0.1');
    await call({method:'POST',headers:{origin:'dsh-app://app',host:'127.0.0.1:5140'},socket:{remoteAddress:'127.0.0.1'}});
    assert.equal(status,200); assert.equal(body.preferExternal,true);
    assert.match((await fetch(body.url)).headers.get('content-security-policy'),/frame-ancestors 'none'/);
  } finally { await api.dispose(); }
});

test('incompatible DSH admission degrades to a logged 503 and missing host APIs are reported once',async()=>{
  const logs=[];const logger=()=>({warn:m=>logs.push(m)});
  const routes=new Map();
  const webServer={register:r=>routes.set(r.path,r.handler)};
  const plugin=apply({webServer,connection:{admit:()=>{throw Error('connection.authentication is not injected')}},console:{addEntry(){}},logger},
    {createServer:()=>assert.fail('must not start a console without admission')});
  assert.deepEqual(plugin.missing,[]);
  const reply=()=>{const res={};res.writeHead=(s)=>{res.status=s};res.end=b=>{res.body=JSON.parse(b)};return res};
  const req={method:'GET',headers:{host:'127.0.0.1:7000'},socket:{remoteAddress:'127.0.0.1'}};
  for(let i=0;i<2;i++){const res=reply();await routes.get('/warp-console/launch')(req,res);assert.equal(res.status,503);assert.match(res.body.error,/不兼容/);}
  assert.equal(logs.length,1);assert.match(logs[0],/不兼容/);
  const bare=apply({logger},{});
  assert.deepEqual(bare.missing,['webServer.register','connection.admit']);assert.equal(bare.mode,'fallback_window');
  assert.equal(logs.length,2);assert.match(logs[1],/缺少 webServer\.register、connection\.admit/);
  await plugin.dispose();await bare.dispose();
});

test('route follows webServer/connection reloads through ctx.inject even when both are already up',async()=>{
  const routes=new Map(); let subscriber;
  const ws={register(r){routes.set(r.path,r);return()=>routes.delete(r.path);}};
  const mkSub=conn=>{const cleanups=[];return {sub:{get:k=>k==='webServer'?ws:k==='connection'?conn:undefined,effect(fn){const c=fn();if(typeof c==='function')cleanups.push(c);}},dispose:()=>cleanups.splice(0).forEach(c=>c())};};
  const stale={admit:()=>({rejection:401})}, fresh={admit:()=>({peer:{principal:{kind:'owner'}}})};
  const api=apply({webServer:ws,connection:stale,console:{addEntry(){}},inject(deps,fn){assert.deepEqual(deps,['webServer','connection']);subscriber=fn;}},{enabled:false});
  assert.equal(routes.size,0,'route must wait for the inject subscriber');
  const first=mkSub(stale); subscriber(first.sub); first.dispose(); assert.equal(routes.size,0);
  subscriber(mkSub(fresh).sub);
  let status; await routes.get('/warp-console/launch').handler({method:'GET',headers:{host:'127.0.0.1:5140'},socket:{remoteAddress:'127.0.0.1'}},{writeHead(s){status=s;},end(){}});
  assert.equal(status,200); await api.dispose();
});
