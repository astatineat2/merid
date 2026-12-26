import {localPath} from '../../core/project-settings.mjs';
import {receiptToolTarget} from '../desktop-audit.mjs';

const names=['list_projects','list_threads','read_thread'].map(name=>'mcp__codex_app__'+name);
const ids=['conversationId','runId','nodeId','jobId','turnId'];
const invalid=()=>{throw Error('工作台只读授权缺失或已结束，请由当前桌面主控重新打开')};

// Called only by the embedding host. Keep the scope in memory, never in launch
// arguments, URLs or the runtime returned to the MCP client.
export function receiptWindows(host){
  const signal=host?.signal,windows=new Set();
  let closed=false;
  if(!(signal instanceof AbortSignal)||signal.aborted)invalid();
  const tools={},targets=[],seen=new Set();
  for(const key of names){
    tools[key]=host.tools?.[key];
    if(typeof tools[key]!=='function')throw Error('桌面宿主缺少原生回执读取工具');
  }
  if(!Array.isArray(host.targets)||!host.targets.length)throw Error('工作台需要指定回执目标');
  for(const source of host.targets){
    const row=Object.fromEntries([...ids,'threadId','repoPath'].map(k=>[k,source?.[k]]));
    if(!localPath(row.repoPath)||![...ids,'threadId'].every(k=>typeof row[k]==='string'&&row[k].trim()&&
        row[k].length<=256&&!/\p{Cc}/u.test(row[k])))throw Error('工作台回执目标字段无效');
    if(Object.hasOwn(source,'nativeToolCall')){
      row.nativeToolCall=receiptToolTarget(source.nativeToolCall);
      if(!row.nativeToolCall)throw Error('工作台原生工具回执目标字段无效');
    }
    const key=JSON.stringify([...ids,'repoPath'].map(k=>row[k]));
    if(seen.has(key))throw Error('工作台回执目标重复');
    seen.add(key);
    targets.push(row);
  }
  function close(){
    if(!closed){
      closed=true;
      signal.removeEventListener('abort',onAbort);
    }
    return Promise.all([...windows].map(stop=>stop()));
  }
  const onAbort=()=>{void close().catch(()=>{})};
  signal.addEventListener('abort',onAbort,{once:true});

  async function open(runtime,launch,tab,worktreePath){
    if(closed||signal.aborted)invalid();
    const {createConsoleServer}=await import('./server.mjs');
    if(closed||signal.aborted)invalid();
    // A separate listener per launch prevents an old page grant from becoming
    // valid for a new turn. End reads synchronously, before waiting for HTTP.
    const local=new AbortController();
    const lifetime=AbortSignal.any([signal,local.signal]);
    let stopping,timer;
    const finish=()=>{void stop().catch(()=>{})};
    function expireAfter(ms){
      clearTimeout(timer);
      if(!lifetime.aborted){
        timer=setTimeout(finish,ms);
        timer.unref();
      }
    }
    const app=createConsoleServer({runtime,
      receiptHost:{tools,targets,signal:lifetime},onReceiptClose:finish,
      onReceiptReady:expireAfter});
    const started=app.start();
    function stop(){
      local.abort();
      clearTimeout(timer);
      return stopping??=started.catch(()=>{}).then(()=>app.stop()).finally(()=>windows.delete(stop));
    }
    windows.add(stop);
    try{
      await started;
      if(lifetime.aborted||!app.supportsCodeExchange)invalid();
      app.server.unref();
      const url=new URL(app.url);
      url.searchParams.set('code',app.issueLaunchCode());
      url.searchParams.set('tab',tab);
      if(worktreePath)url.searchParams.set('worktreePath',worktreePath);
      expireAfter(60_000);
      const result=await launch(url.href);
      if(!result?.launched||lifetime.aborted)invalid();
      return {mode:'web_window',opened:true,detached:false,origin:app.url,tab,
        windowMode:['edge_app','browser'].includes(result.mode)?result.mode:null,
        note:'已打开工作台。回执只读权限限本次窗口和当前宿主授权，关闭或刷新后请从主控重新打开。'};
    }catch{
      await stop().catch(()=>{});
      throw Error('工作台未能打开或只读授权已结束，请由当前桌面主控重新打开');
    }
  }
  return {open,close};
}
