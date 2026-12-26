import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join,resolve} from 'node:path';
import {access,readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {withLock,readJson,atomicJson} from './task-store.mjs';
import stamp from './build.json' with {type:'json'};

const clients={codex:'codex',legacy:'codex',claude:'claude-code',dsh:'dsh',antigravity:'Antigravity'};
const ids=[...Object.keys(clients),'web','desktop','drawer'];
const requireOk=value=>{if(!value)throw Error('启动检查未通过')};
const run=promisify(execFile);

// Only start this installed application. Never accept a command, URL, or file path from the panel.
async function launch(root,entry,build){
  const {stdout}=await run(process.execPath,[join(root,'core/start-check.mjs'),entry],{
    cwd:root,windowsHide:true,timeout:8000,maxBuffer:4096,
    env:{...process.env,WARP_VERSION_PROBE:'1',WARP_ENTRY:entry,CODEX_DUAL_BRIDGE_APP_HTML:''}
  });
  requireOk(stdout.trim()===build);
}
export async function startChecks({root,home,disk,registered,records,runOne=launch}){
  if(stamp.channel==='public'||disk?.channel==='public')return {unavailable:true,reason:'public_single_dir'};
  try{await access(resolve(root,'../版本.json'))}catch(error){
    return error.code==='ENOENT'?{unavailable:true,reason:'public_single_dir'}:{unavailable:true};
  }
  if(!disk||disk.build!==stamp.build||registered?.timedOut||registered?.rows?.web!=='已安装')return {unavailable:true};
  const file=join(home,'release-start.json');
  try{
    return await withLock(file+'.lock',async()=>{
      const manifest=await readJson(resolve(root,'../版本.json'));
      requireOk(manifest?.channel==='stable'&&manifest.build===disk.build&&manifest.version===stamp.version);
      const isCurrent=async()=>{const now=await readJson(join(root,'core/build.json'));return now?.build===disk.build};
      requireOk(await isCurrent());
      for(const path of ['core/start-check.mjs','core/build.json','hosts/mcp-server.mjs','hosts/web-console/server.mjs','hosts/dsh-plugin/server.mjs']){
        requireOk(createHash('sha256').update(await readFile(join(root,path))).digest('hex')===manifest.assets?.[path]);
      }
      const now=Date.now(),prior=await readJson(file).catch(()=>null);
      const rows={},queue=[];
      for(const id of ids){
        if(!['已登记','已安装'].includes(registered.rows[id])){rows[id]='skipped';continue}
        if(records.some(r=>r.entry===id&&!r.expired&&!r.closed&&!r.probe&&r.instance)){
          rows[id]='existing';continue;
        }
        if(prior?.build===disk.build&&prior.at<=now&&now-prior.at<15000&&prior.rows?.[id]==='passed'){
          rows[id]='passed';continue;
        }
        queue.push(id);
      }
      await Promise.all(Array.from({length:3},async()=>{
        while(queue.length){
          const id=queue.shift();
          try{await runOne(root,id,disk.build);rows[id]='passed'}catch{rows[id]='failed'}
        }
      }));
      requireOk(await isCurrent());
      const report={build:disk.build,at:Date.now(),rows};
      await atomicJson(file,report);
      return report;
    },{waitMs:0});
  }catch(e){return e.name==='LockBusyError'?{busy:true}:{unavailable:true}}
}

// The short-lived service has no peer with permission to send further tool calls.
async function verify(entry){
  requireOk(ids.includes(entry)&&process.env.WARP_VERSION_PROBE==='1');
  const {createMcpRuntime,handleJsonRpc}=await import('../hosts/mcp-server.mjs');
  const rt=await createMcpRuntime({standby:true});
  let server,float;
  try{
    const rpc=async(method,params)=>{
      const r=await handleJsonRpc(rt,{jsonrpc:'2.0',id:1,method,params});
      requireOk(r.result&&!r.result.isError);return r.result;
    };
    const hello=await rpc('initialize',{clientInfo:{name:clients[entry]||'web',version:'1'},capabilities:{}});
    requireOk(hello.capabilities?.tools);
    const flow=await rpc('tools/call',{name:'agent_orchestrate',arguments:{action:'get_pipeline'}});
    requireOk(flow.structuredContent?.pipeline?.workflow);
    if(['antigravity','codex'].includes(entry)){
      const {resources}=await rpc('resources/list',{});
      const {contents}=await rpc('resources/read',{uri:resources[0].uri});
      requireOk(contents[0].text.includes(stamp.build));
    }else if(!clients[entry]){
      const {createConsoleServer}=await import('../hosts/web-console/server.mjs');
      let url;
      if(entry==='web'){
        server=createConsoleServer({runtime:rt});await server.start();
        url=server.url+'?code='+server.issueLaunchCode();
      }else{
        const {createWarpConsole}=await import('../hosts/dsh-plugin/server.mjs');
        float=createWarpConsole({logger:()=>({warn(){}})},{createServer:opts=>createConsoleServer({...opts,runtime:rt})});
        url=(await float.launch()).url;
      }
      const page=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(2500)});
      requireOk(page.ok&&(await page.text()).includes(stamp.build));
    }
  }finally{await float?.dispose();await server?.stop();await rt.closeConsole()}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{await verify(process.argv[2]);console.log(stamp.build)}catch{process.exitCode=1}
}
