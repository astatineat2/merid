import test from 'node:test';
import assert from 'node:assert/strict';
import {apply,createWarpConsole} from '../../hosts/dsh-plugin/server.mjs';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {fileURLToPath} from 'node:url';

test('DSH native manager registers the local server once per lifecycle and preserves existing or disabled entries',()=>{
 const rows=[],registrations=[];
 let mount;
 const ctx={inject(deps,fn){if(deps.includes('mcpManager'))mount=fn},effect(fn){fn()}};
 apply(ctx);
 const sub={mcpManager:{list:()=>rows,register(name,entry){registrations.push({name,entry});rows.push({name})}}};
 mount(sub);mount(sub);
 assert.deepEqual(registrations,[{name:'codex-dual-bridge',entry:{transport:'stdio',command:'node',args:[fileURLToPath(new URL('../../hosts/mcp-server.mjs',import.meta.url))]}}]);
 rows[0].enabled=false;mount(sub);assert.equal(registrations.length,1);
 rows.length=0;mount(sub);assert.equal(registrations.length,2);
 for(const config of [{enabled:false},{mcp:false}]){
   mount=null;apply(ctx,config);assert.equal(mount,null);
 }
});

test('authenticated Desktop opens only on click, coalesces overlapping clicks and never returns a code',async t=>{
 let route,opened=0,issued=0;
 const api=createWarpConsole({webServer:{register(r){route=r}},connection:{admit:()=>{throw Error('must not reauthenticate')}}},{
  createServer:()=>({start:()=> 'http://127.0.0.1:34567/',issueLaunchCode(frame,entry){
    assert.equal(frame,undefined);assert.equal(entry,'desktop');return 'once'+(++issued)},stop(){}}),
  openWindow:async url=>{assert.equal(url,'http://127.0.0.1:34567/?code=once1');opened++;return {launched:true}}
 });
 t.after(()=>api.dispose());assert.equal(route.auth,'required');
 const owner={principal:{kind:'owner'}};
 const call=async(method,peer,origin,ip='127.0.0.1')=>{
  let status,body;
  const req={method,headers:{host:'127.0.0.1:4567','x-warp-dsh-client':'desktop',origin},socket:{remoteAddress:ip}};
  await route.handler(req,{writeHead(s){status=s},end(b){body=JSON.parse(b)}},peer);return {status,body};
 };
 for(const [peer,origin,ip] of [[{principal:{kind:'guest'}}],[{...owner,signal:{aborted:true}}],[owner,'https://untrusted.invalid'],[owner,undefined,'192.0.2.1']]){
   assert.equal((await call('POST',peer,origin,ip)).status,403);
 }
 assert.deepEqual(await call('GET',owner),{status:200,body:{enabled:true}});
 assert.equal(issued,0);
 const both=await Promise.all([call('POST',owner),call('POST',owner,'dsh-app://app')]);
 for(const r of both)assert.deepEqual(r,{status:200,body:{opened:true}});
 assert.equal(opened,1);assert.equal(issued,1);
});
test('DSH client exports apply and desktop does not redirect the conversation or open another popup',async()=>{
 let client;
 const source=readFileSync(new URL('../../hosts/dsh-plugin/client.js',import.meta.url),'utf8');
 runInNewContext(source,{window:{__ModuleLoader__:{load(s){client=s.factory()}}},URL});
 assert.equal(client.apply,client.activate);
 const doc={defaultView:{location:{protocol:'dsh-app:'}},createElement(){return {style:{},attrs:{},children:[],append(...kids){this.children.push(...kids)},setAttribute(k,v){this.attrs[k]=v},addEventListener(){}}}};
 doc.body=doc.createElement();const calls=[];
 const ui=client.mountWarpFloat({doc,fetchImpl:async(_,options)=>{calls.push(options.headers['X-Warp-Dsh-Client']);return {json:async()=>({opened:true})}}});
 await ui.open();assert.deepEqual(calls,['desktop']);
 const [,status,frame]=ui.container.children[1].children;
 assert.match(status.textContent,/已在独立窗口/);assert.equal(frame.src,undefined);
});
test('DSH desktop embeds only its own workbench, never launches an external window for sidebar',async t=>{
 const {createConsoleServer}=await import('../../hosts/web-console/server.mjs');
 let route,server,opens=0;
 const api=createWarpConsole({webServer:{register(r){route=r}},connection:{admit(){throw Error()}}},{
  createServer:()=>server=createConsoleServer({runtime:{},hostName:'dsh'}),openWindow(){opens++}
 });
 t.after(()=>api.dispose());
 const call=async(method,kind='owner',origin)=>{
  let status,body;
  await route.handler({method,headers:{host:'127.0.0.1:4567','x-warp-dsh-client':'sidebar',origin},socket:{remoteAddress:'127.0.0.1'}},
    {writeHead(s){status=s},end(s){body=JSON.parse(s)}},{principal:{kind}});
  return {status,body};
 };
 assert.deepEqual(await call('GET'),{status:200,body:{enabled:true,sidebar:true}});
 assert.equal((await call('POST','guest')).status,403);
 for(const source of ['https://other.invalid','dsh-app://shell','http://127.0.0.1:4567']){
  assert.equal((await call('POST','owner',source)).status,403);
 }
 assert.equal(server,undefined);
 const sidebar=await call('POST','owner','dsh-app://app');
 assert.equal(sidebar.status,200);assert.equal(opens,0);
 assert.deepEqual(Object.keys(sidebar.body),['url']);
 const page=await fetch(sidebar.body.url);
 assert.equal(page.status,200);
 assert.match(page.headers.get('content-security-policy'),/frame-ancestors dsh-app:\/\/app;/);
 assert.throws(()=>server.issueLaunchCode('dsh-app://app','drawer'));
 assert.throws(()=>server.issueLaunchCode('dsh-app://other','desktop'));
});
test('Codex launcher inspection uses declared Node even when the inspector runs elsewhere',async t=>{
 const {inspectRelease}=await import('../../core/release-inspect.mjs');
 const {mkdtemp,mkdir,writeFile,rm}=await import('node:fs/promises');
 const {join,dirname}=await import('node:path');
 const {tmpdir}=await import('node:os');
 const home=await mkdtemp(join(tmpdir(),'warp-launch-'));
 t.after(()=>rm(home,{recursive:true,force:true}));
 async function put(path,value){await mkdir(dirname(path),{recursive:true});await writeFile(path,typeof value==='string'?value:JSON.stringify(value))}
 const root=join(home,'app'),codexHome=join(home,'.codex'),disk={version:'5.7.13',build:'a'.repeat(64)};
 const cached=join(codexHome,'plugins/cache/warp-local/warp',disk.version);
 const program=join(home,'runtime/node.exe'),other=join(home,'other/node.exe'),server=join(root,'hosts/mcp-server.mjs');
 for(const f of [program,other,server])await put(f,'');
 const manifest=(command,arg=server)=>({mcpServers:{warp:{command,args:[arg],env:{WARP_ENTRY:'codex'}}}});
 await put(join(home,'codex-plugin/.mcp.json'),manifest(program));
 await put(join(cached,'.codex-plugin/plugin.json'),{name:'warp',version:disk.version});
 await put(join(codexHome,'config.toml'),'[plugins."warp@warp-local"]\nenabled=true\n');
 const check=async entry=>{
  await put(join(cached,'.mcp.json'),entry);
  return (await inspectRelease(root,disk,{homeDir:home,codexHome,dshHome:join(home,'.dsh')})).rows.codex;
 };
 assert.equal(await check(manifest(program)),'已登记');
 assert.equal(await check(manifest(other)),'登记异常');
 assert.equal(await check(manifest(program,other)),'登记异常');
 await rm(program);
 assert.equal(await check(manifest(program)),'登记异常');
});
