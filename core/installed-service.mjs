import {createHash} from 'node:crypto';
import {readFile,readdir,realpath,lstat} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {readJson} from './task-store.mjs';
import {validBuild} from './release-status.mjs';
import {diskBuild} from './release-watch.mjs';
import {isDeepStrictEqual} from 'node:util';

const root=resolve(import.meta.dirname,'..');
const release=join(root,'..','版本.json');
const check=ok=>{if(!ok)throw Error('未能核实本机服务版本')};
const sha=data=>createHash('sha256').update(data).digest('hex');
// Accept only this additive switch. Never accept an overwrite, removal
// or a change to paths, permissions or any other field.
export function compatibleConfig(previous,next){
  if(!previous||!next||Array.isArray(previous)||Array.isArray(next)||
     typeof previous!=='object'||typeof next!=='object')return false;
  if(isDeepStrictEqual(previous,next))return true;
  if(Object.hasOwn(previous,'claudeTerminalFallback')||typeof next.claudeTerminalFallback!=='boolean')return false;
  const {claudeTerminalFallback,...rest}=next;
  return isDeepStrictEqual(previous,rest);
}
export function retryWindow(){
  let build,count,after;
  function reset(key){build=key;count=0;after=0}
  return {reset,ready(key,now=Date.now()){
    if(key!==build)reset(key);
    return now>=after;
  },fail(key,now=Date.now()){
    if(key!==build)reset(key);
    after=count<3?now+5000*2**count++:Infinity;
  }};
}
export async function nextRelease(current,entry){
  const target=await readJson(release);
  if(!validBuild(target)||target.channel!=='stable'||target.build===current.build||
    target.handoff?.from!==current.build||target.handoff.protocol!==1||
    !Array.isArray(target.handoff.entries)||!target.handoff.entries.includes(entry))return;
  check(target.build.length===64&&target.assets&&target.build===(await diskBuild(root))?.build);
  return target;
}
// The deployment owns this immutable directory. A panel can never specify a loader path.
export async function prepareService(current,target,entry,old){
  const dir=resolve(root,'..','versions',target.build,'app');
  check(await realpath(dir)===dir&&await realpath(root)===root);
  for(const key of ['hosts/mcp-server.mjs','hosts/web-console/dist/index.html','hosts/console-operations.mjs',
    'hosts/console-routes.mjs','core/build.json'])check(Object.hasOwn(target.assets,key));
  const files=await readdir(dir,{recursive:true,withFileTypes:true});
  const names=files.filter(f=>f.isFile());
  check(!files.some(f=>!f.isFile()&&!f.isDirectory())&&names.length===Object.keys(target.assets).length);
  for(const file of names){
    const path=join(file.parentPath,file.name),key=path.slice(dir.length+1).replaceAll('\\','/');
    check(!key.includes('node_modules')&&Object.hasOwn(target.assets,key)&&await realpath(path)===path);
    check(sha(await readFile(path))===target.assets[key]&&sha(await readFile(join(root,key)))===target.assets[key]);
  }
  const tag=await readJson(join(dir,'core/build.json'));
  check(tag.build===target.build&&tag.version===target.version);
  const verify=async()=>check(isDeepStrictEqual(target,await nextRelease(current,entry)));
  await verify();
  const load=name=>{check(Object.hasOwn(target.assets,name));return import(pathToFileURL(join(dir,name)))};
  const api=await load('hosts/mcp-server.mjs');
  const candidate=await api.createMcpRuntime({configDir:old.configDir,serviceRoot:root,standby:true,consoleLauncher:old.serviceLauncher});
  try{
    check(candidate.home===old.home&&compatibleConfig(old.config,candidate.config));
    const recheck=async()=>{
      await verify();
      check(isDeepStrictEqual(candidate.config,await readJson(join(old.configDir,'config.json'),{})));
    };
    await recheck();
    const flow=await candidate.callTool('agent_orchestrate',{action:'get_pipeline'});
    check(flow?.pipeline?.workflow);
    return {candidate,api,verify:recheck,load,html:()=>readFile(join(dir,'hosts/web-console/dist/index.html'),'utf8')};
  }catch(e){await candidate.closeConsole();throw e}
}
export async function idle(rt){
  if(!rt.serviceIdle())return false;
  const workers=await readJson(join(rt.home,'active-workers.json'),{workers:[]});
  if(!Array.isArray(workers.workers))return false;
  // Retire only our runtime. Never close another service's RPC channel.
  // Unidentified workers remain a barrier.
  for(const w of workers.workers){
    if(w?.agent!=='codex'||!Number.isSafeInteger(w.pid)||w.pid<=0||
       !Number.isSafeInteger(w.owner)||w.owner<=0)return false;
    if(w.owner!==process.pid){
      if(!Number.isSafeInteger(w.startedAt)||w.startedAt<=0)return false;
      continue;
    }
    const adapter=rt.adapters?.codex;
    const client=await adapter?.connection;
    if(!client||client.dead||client.child?.pid!==w.pid||client.pending?.size!==0||
      adapter.pendingStarts?.size!==0||adapter.byTurn?.size!==0||
      !adapter.threads||[...adapter.threads.values()].some(t=>!t.released&&!t.ephemeral))return false;
  }
  const locked=await lstat(join(rt.home,'active-workers.lock')).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e});
  if(locked)return false;
  const paths=await readdir(rt.home,{recursive:false,withFileTypes:true});
  const dirs=[join(rt.home,'workflow-runs')];
  if(paths.some(f=>f.name==='projects'&&f.isDirectory())){
    for(const f of await readdir(join(rt.home,'projects'),{withFileTypes:true})){
      if(f.isDirectory())dirs.push(join(rt.home,'projects',f.name,'workflow-runs'));
    }
  }
  for(const dir of dirs){
    const files=await readdir(dir).catch(e=>{if(e.code==='ENOENT')return [];throw e});
    for(const name of files){
      if(!name.endsWith('.json')||name==='index.json')continue;
      const record=await readJson(join(dir,name));
      if(!['succeeded','failed','cancelled','degraded','completed','stopped'].includes(record?.status))return false;
    }
  }
  return rt.serviceIdle();
}

async function contract(api,rt){
  const result=[];
  for(const method of ['tools/list','resources/list']){
    const reply=await api(rt,{jsonrpc:'2.0',method,id:1});
    check(reply?.result);result.push(reply.result);
  }
  return result;
}
// Only app-only action names may grow. Preserve every existing tool, its
// position, permissions, input constraints, metadata and the resource list.
export function compareContracts(before,after){
  if(isDeepStrictEqual(before,after))return 'same';
  const panel=pair=>{
    const tools=pair?.[0]?.tools;
    if(!Array.isArray(tools)||tools.filter(t=>t?.name==='app_console_action').length!==1)return;
    const tool=tools.find(t=>t?.name==='app_console_action');
    if(!isDeepStrictEqual(tool._meta?.ui?.visibility,['app']))return;
    const input=tool.inputSchema,action=input?.properties?.action;
    if(input?.type!=='object'||input.additionalProperties!==false||!Array.isArray(input.required)||
      !input.required.includes('action')||action?.type!=='string')return;
    const values=action.enum;
    if(Array.isArray(values)&&values.length&&new Set(values).size===values.length&&
      values.every(v=>typeof v==='string'&&/^[a-z][a-z0-9_]*$/.test(v)))return action;
  };
  const old=panel(before),next=panel(after);
  if(!old||!next||next.enum.length<=old.enum.length||
    !old.enum.every(v=>next.enum.includes(v)))return 'incompatible';
  const normalized=structuredClone(after);
  panel(normalized).enum=old.enum;
  return isDeepStrictEqual(before,normalized)?'added':'incompatible';
}
// A native view can stay mounted only when its served document is the same,
// including template and script, except for the build stamp and its CSP digest.
function panelIdentity(html,stamp){
  if(typeof html!=='string'||!validBuild(stamp))return;
  const script=html.split('<script>');
  if(script.length!==2)return;
  const parts=script[1].split('</script>');
  if(parts.length!==2)return;
  const hash=createHash('sha256').update(parts[0].replace(/\r\n?/g,'\n')).digest('base64');
  const policy="script-src 'sha256-"+hash+"'";
  const tag='{version:"'+stamp.version+'",build:"'+stamp.build+'"}';
  if(script[0].split(policy).length!==2||parts[0].split(tag).length!==2)return;
  return sha(JSON.stringify([script[0].replace(policy,'script-src'),parts[0].split(tag),parts[1]]));
}
async function nativeResource(api,rt,target){
  const list=await api(rt,{jsonrpc:'2.0',method:'resources/list',id:1});
  const uri=list.result?.resources?.[0]?.uri;
  check(uri==='ui://codex-dual-bridge/console.html');
  const response=await api(rt,{jsonrpc:'2.0',method:'resources/read',params:{uri},id:2});
  const html=response.result?.contents?.[0]?.text;
  check(typeof html==='string'&&sha(html)===target.assets['hosts/mcp-app/dist/console.html']);
  const identity=panelIdentity(html,target);
  check(identity);
  return identity;
}
// One controller per genuine stdio pipe. All requests remain serialized by the transport.
export function servicePipe(initial,handle,stamp,connection,identify,notify){
  let live=initial,rpc=handle,current=stamp,init,hello,entry,pinned=false;
  const retry=retryWindow();
  let repeated=false,served,view,permitUntil=0,lastTicket=0;
  const native=()=>live.supportsMcpApps&&['antigravity','codex','legacy'].includes(entry);
  const canMove=()=>!repeated&&(!pinned||(native()&&view&&Date.now()<permitUntil));
  function observe(message,response){
    if(message.method==='resources/read'){
      view=null;
      served=panelIdentity(response?.result?.contents?.[0]?.text,current);
      permitUntil=0;
    }
    if(message.method!=='tools/call')return;
    if(message.params?.name==='app_console_state'||message.params?.name==='open_console')permitUntil=0;
    if(message.params?.name!=='app_console_action')return;
    const a=message.params.arguments;
    const data=response?.result?.structuredContent;
    // A passive poll must never grant or extend permission. Don't let it
    // repeatedly cancel a clean panel's shorter handoff window either.
    if(!response?.result?.isError&&data&&
      (a?.action==='workflow_notices'||(a?.action==='active_jobs_poll'&&Array.isArray(data.jobs)&&!data.jobs.length)))return;
    permitUntil=0;
    if(a?.action==='release_check'){
      const rows=data?.rows?.filter(r=>r.instance===data.instance&&r.view&&!r.expired);
      const row=rows?.[0];
      if(!response?.result?.isError&&data&&!data.partial&&rows?.length===1&&row.view===a.panelView&&
         row.workflowReady&&!row.failed&&!row.probe&&!row.draft&&!row.jobs&&row.connection===connection&&row.panel){
        view={id:row.view,panel:row.panel,repoPath:a.repoPath,at:Date.now(),
          identity:row.panel.build===current.build?served:row.panelReused?view?.identity:undefined};
        if(live.recheckView===view.id)live.recheckView=null;
        if(a.panelRequest==='all')retry.reset();
      }else view=null;
    }else if(a?.action==='release_poll'){
      if(Array.isArray(data?.items)&&view?.id===a.panelView){
        for(const t of data.items)if(t.kind==='check'&&t.until>lastTicket){
          lastTicket=t.until;retry.reset();
        }
      }
      permitUntil=!response?.result?.isError&&Array.isArray(data?.items)&&!data.items.length&&!data.recheck&&view&&view.id===a.panelView&&Date.now()-view.at<60000&&
        a.panelReady===true&&a.panelDirty===false?Date.now()+5000:0;
    }
  }
  const transition=async state=>{
    if(live.transition===state)return;
    live.transition=state;
    if(view&&state==='failed')live.recheckView=view.id;
    await live.beat?.();
  };
  async function dispatch(message){
    const name=message?.params?.name;
    if(message?.method==='resources/read'||name==='app_console_action'||name==='app_console_state'||
      name==='open_console'&&live.supportsMcpApps)pinned=true;
    const result=await rpc(live,message);
    if(native()&&message)observe(message,result);
    if(init&&message?.method==='initialize')repeated=pinned=true;
    if(!init&&message?.method==='initialize'&&result?.result){
      init=message;hello=result.result;entry=identify(live.hostClient);
      if(entry!=='unknown')live.attachService(connection);
    }
    return result;
  }
  async function tick(quiet){
    if(!init||!quiet()||!['codex','legacy','claude','dsh','antigravity'].includes(entry))return;
    let target,prepared;
    try{
      target=await nextRelease(current,entry);
      if(!target){
        retry.reset();
        if(live.transition&&live.transition!=='switched')await transition(null);
        return;
      }
      if(live.retryHandoff){retry.reset();live.retryHandoff=false}
      if(!retry.ready(target.build))return;
      if(!canMove())return await transition('panel');
      if(!await idle(live))return await transition('waiting');
      prepared=await prepareService(current,target,entry,live);
      const {candidate,api,verify}=prepared;
      candidate.toolListNotifications=live.toolListNotifications;
      const ready=await api.handleJsonRpc(candidate,init);
      check(ready.result?.protocolVersion===hello.protocolVersion&&isDeepStrictEqual(ready.result.capabilities,hello.capabilities));
      const change=compareContracts(await contract(rpc,live),await contract(api.handleJsonRpc,candidate));
      check(change==='same'||(change==='added'&&native()&&hello.capabilities.tools?.listChanged===true&&typeof notify==='function'));
      if(native()){
        const identity=await nativeResource(api.handleJsonRpc,candidate,target);
        if(view&&identity===view.identity)candidate.reusedPanel={view:view.id,...view.panel};
      }
      const flow=await api.handleJsonRpc(candidate,{jsonrpc:'2.0',method:'tools/call',id:1,
        params:{name:'agent_orchestrate',arguments:{action:'get_pipeline',...(view?.repoPath?{repoPath:view.repoPath}:{})}}});
      check(flow.result?.structuredContent?.pipeline?.workflow);
      await verify();
      if(!await idle(live)||!quiet()||!canMove())return await transition('waiting');
      const old=live;
      candidate.standby=false;candidate.managed=true;candidate.transition='switched';
      if(native()&&view)candidate.recheckView=view.id;
      candidate.attachService(connection);
      permitUntil=0;
      live=candidate;rpc=api.handleJsonRpc;current=target;prepared=null;
      try{
        if(change==='added')await notify({jsonrpc:'2.0',method:'notifications/tools/list_changed'});
      }finally{
        await old.closeConsole().catch(()=>{});
        old.adapters?.codex?.connection?.then(client=>client?.close()).catch(()=>{});
      }
    }catch(e){
      if(target)retry.fail(target.build);
      await transition('failed');
    }finally{if(prepared)await prepared.candidate.closeConsole().catch(()=>{})}
  }
  return {dispatch,tick,close:()=>live.closeConsole()};
}
