import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {classify,entries,panelRequired,rowsFor} from '../../core/release-status.mjs';
import {releaseWatch,diskBuild,identifyHost} from '../../core/release-watch.mjs';
import stamp from '../../core/build.json' with {type:'json'};
import {createMcpRuntime,handleJsonRpc} from '../../hosts/mcp-server.mjs';
import {createConsoleServer} from '../../hosts/web-console/server.mjs';

const old={version:'5.6.2',build:'a'.repeat(40)};
const current={entry:'antigravity',service:stamp,instance:randomUUID(),view:randomUUID(),panel:stamp,draft:false,checked:true};
test('区分旧服务、新旧面板、同版不同构建、未启动、已过期、失败及新连接',()=>{
 for(const [changes,want] of [
  [{service:old,draft:true,jobs:2},'待重连'],[{service:{...stamp,build:'9'.repeat(64)}},'待重连'],
  [{panel:old},'待刷新'],[{started:false},'未启动'],[{panel:null},'待核验'],[{expired:true},'待核验'],
  [{probe:true},'待核验'],[{checked:false},'待核验'],[{failed:true},'失败'],[{},'已生效']
 ])assert.equal(classify(stamp,{...current,...changes}).state,want);
 assert.equal(classify(null,current).state,'待核验');
 assert.equal(classify({conflict:true},current).state,'失败');
 assert.equal(rowsFor(stamp,[]).length,8);
 for(const entry of Object.keys(entries))assert.equal(classify(stamp,{...current,entry,panel:null}).state,panelRequired(entry)?'待核验':'已生效');
});
test('同一目录服务启动后磁盘升级、重复同步、回退，保留多实例、多窗口和有草稿的任务',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'warp-release-')),root=join(dir,'app'),home=join(dir,'data');
 await mkdir(join(root,'core'),{recursive:true});
 const disk=join(dir,'版本.json'),marker=join(root,'core/build.json');
 const put=async b=>{const managed=JSON.stringify({...b,channel:'stable'});await writeFile(marker,managed);await writeFile(disk,managed);};
 await put(stamp);
 const one=releaseWatch({root,home}),two=releaseWatch({root,home});
 const check=(observer,changes={})=>observer.check({entry:'web',view:current.view,panel:stamp,draft:true,jobs:2,checked:true,...changes});
 await check(one);await check(one);
 await check(one,{view:randomUUID(),panel:old});
 const result=await check(two);
 const windows=result.rows.filter(r=>r.entry==='web');
 assert.equal(windows.length,3);assert.equal(new Set(windows.map(r=>r.instance)).size,2);
 assert.equal(windows.filter(r=>r.state==='待刷新').length,1);
 assert.ok(windows.every(r=>r.draft&&r.jobs===2));
 await put(old);
 assert.equal((await check(one)).rows.find(r=>r.instance&&r.view===current.view).state,'待重连');
 await writeFile(marker,JSON.stringify({...stamp,channel:'stable'}));assert.equal((await diskBuild(root)).conflict,true);
 await put(stamp);assert.equal((await check(one)).rows.find(r=>r.instance&&r.view===current.view).state,'已生效');
 await writeFile(disk,JSON.stringify({version:'5.6.2',tree:old.build}));
 assert.deepEqual(await diskBuild(root),old);
 await assert.rejects(check(one,{view:'../bad'}));await assert.rejects(check(one,{panel:{...stamp,build:'bad'}}));
});
const args=()=>({panelView:randomUUID(),panelVersion:stamp.version,panelBuild:stamp.build,panelDirty:false,panelSelection:false});
async function runtime(){
 const home=await mkdtemp(join(tmpdir(),'warp-runtime-'));
 return createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home}});
}
test('Codex 新旧入口必须可区分，MCP 原侧栏选择后才核验',async()=>{
 assert.equal(identifyHost({kind:'codex'},''),'unknown');
 for(const name of ['codex','legacy'])assert.equal(identifyHost({kind:'codex'},name),name);
 const rt=await runtime();
 await handleJsonRpc(rt,{jsonrpc:'2.0',id:1,method:'initialize',params:{clientInfo:{name:'Antigravity'}}});
 const a=args();
 const run=async panelSelection=>rt.callTool('app_console_action',{action:'release_check',...a,panelSelection});
 const row=r=>r.rows.find(x=>x.view===a.panelView);
 const initial=row(await run(false));
 assert.equal(initial.checked,false);
 assert.ok(['待核验','待重连'].includes(initial.state));
 assert.equal(row(await run(true)).entry,'antigravity');
 assert.equal(row(await run(true)).checked,true);
 await assert.rejects(rt.callTool('app_console_action',{action:'release_check',...a,entry:'web'}));
 await rt.closeConsole();
});
test('DSH 同一服务启动的桌面、网页浮窗分别回执，未提供入口时不猜测',async t=>{
 const rt=await runtime(),server=createConsoleServer({runtime:rt,hostName:'dsh'});
 await server.start();t.after(()=>server.stop());
 for(const entry of ['desktop','drawer','unknown']){
  const code=server.issueLaunchCode(undefined,entry);
  const post=async (path,body,grant)=>fetch(server.url+'api/'+path,{method:'POST',headers:{Origin:new URL(server.url).origin,'Content-Type':'application/json','X-Warp-Exchange':'1',...(grant?{Authorization:'Bearer '+grant}:{})},body:JSON.stringify(body)});
  const login=await post('auth/exchange',{code});assert.equal(login.status,200);
  const data=args(),res=await post('release/check',data,(await login.json()).grant);
  assert.equal(res.status,200);const r=await res.json();
  assert.equal(r.rows.find(x=>x.view===data.panelView).entry,entry);
 }
});
test('构建包含相同的面板版本，原有主界面布局未拆分',async()=>{
 for(const path of ['mcp-app/dist/console.html','web-console/dist/index.html']){
  const html=await readFile(new URL('../../hosts/'+path,import.meta.url),'utf8');
  assert.ok(html.includes(stamp.build));assert.ok(html.includes('id="settingsPanel"'));
  assert.ok(html.includes('id="longRunBox"'));assert.ok(html.includes('id="releaseBox"'));
 }
});
