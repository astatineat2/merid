import {operationHttpMethod,operationToApiPath} from '../../console-routes.mjs';
import {boot} from './app.js';
import {limitRequests} from './limit.js';
import {projectArgs} from './project-ui.js';
import {copyChatCommand} from './ui.js';

function createWebTransport(){
  const url=new URL(location.href), tab=url.searchParams.get('tab'), worktreePath=url.searchParams.get('worktreePath');
  const fromUrl=url.searchParams.get('token');
  const launchCode=url.searchParams.get('code');
  let sessionGrant=fromUrl;
  try{
    if(fromUrl)sessionStorage.setItem('warp_api_session',fromUrl);
    else if(!launchCode)sessionGrant=sessionStorage.getItem('warp_api_session');
  }catch{/* private browsing fallback uses in-memory grant */}
  if(fromUrl){
    url.searchParams.delete('token');
    history.replaceState(null,'',url.pathname+url.search);
  }
  const media=matchMedia('(prefers-color-scheme: dark)');
  const getHostContext=()=>({theme:media.matches?'dark':'light'});
  let capabilities=new Set(),managed=false,drawer=false;
  async function call(action,params={}){
    if(action!=='state'&&!capabilities.has(action))throw Error('独立 Web 控制台未提供该操作');
    const method=operationHttpMethod(action);
    const authHeader=['Bearer',sessionGrant??''].join(' ');
    let path=`/api/${operationToApiPath(action)}`;
    if(method==='GET'&&params&&typeof params==='object'){
      const qs=new URLSearchParams();
      for(const [k,v] of Object.entries(params)){
        if(v===undefined||v===null)continue;
        if(typeof v!=='string')throw Error('GET 操作仅支持字符串查询参数');
        qs.set(k,v);
      }
      if([...qs].length)path+=`?${qs}`;
    }
    const r=await fetch(path,{method,mode:'same-origin',redirect:'error',
      headers:{Authorization:authHeader,'Content-Type':'application/json'},
      ...(method==='GET'?{}:{body:JSON.stringify(params)}),
    });
    if(r.headers?.get?.('X-Warp-Standalone')==='1')managed=true;
    if(r.headers?.get?.('X-Warp-Drawer')==='1')drawer=true;
    const result=await r.json();
    if(!r.ok)throw Error(result.error??`请求失败 (${r.status})`);
    return result;
  }
  const queued=limitRequests(call,2);
  const poll=limitRequests(({action,...params})=>call(action,params),1);
  return {
    mode:'web',
    registerView(view){
      window.addEventListener('pagehide',e=>{
        if(!managed||!sessionGrant||e.persisted||(!drawer&&window.parent!==window))return;
        void fetch('/api/console/leave',{method:'POST',mode:'same-origin',redirect:'error',keepalive:true,
          headers:{Authorization:'Bearer '+sessionGrant,'Content-Type':'application/json'},
          body:JSON.stringify({view})}).catch(()=>{});
      });
    },
    async upgrade(view,safe){
      const ready=()=>managed&&(drawer||window.parent===window)&&sessionGrant&&sessionStorage.getItem('warp_api_session')===sessionGrant&&safe();
      if(!ready())return;
      const r=await fetch('/api/console/upgrade',{method:'POST',mode:'same-origin',redirect:'error',
        headers:{Authorization:'Bearer '+sessionGrant,'Content-Type':'application/json'},body:JSON.stringify({view})});
      if(r.ok&&(await r.json()).reload===true&&ready())location.reload();
    },
    async connect(){
      if(!sessionGrant&&launchCode){
        const r=await fetch('/api/auth/exchange',{method:'POST',mode:'same-origin',redirect:'error',
          headers:{'Content-Type':'application/json','X-Warp-Exchange':'1'},body:JSON.stringify({code:launchCode})});
        if(r.ok){
          const body=await r.json();
          if(body?.grant){
            sessionGrant=body.grant;
            if(body.scopedReceipt===true){
              // A host-bound grant lives only in this document, including on reload.
              try{sessionStorage.removeItem('warp_api_session')}catch{}
              window.addEventListener('pagehide',()=>{
                const grant=sessionGrant;
                sessionGrant=null;
                void fetch('/api/auth/revoke',{method:'POST',mode:'same-origin',redirect:'error',
                  keepalive:true,headers:{Authorization:'Bearer '+grant}}).catch(()=>{});
              },{once:true});
            }else try{sessionStorage.setItem('warp_api_session',sessionGrant);}catch{}
            url.searchParams.delete('code');
            history.replaceState(null,'',url.pathname+url.search);
          }
        }
      }
      if(!sessionGrant)throw Error('请使用完整启动链接打开经纬工作台');
    },
    poll,
    async request(name,args={}){
      if(name==='app_console_action'){const {action,...params}=args;return queued(action,params)}
      if(name!=='app_console_state')throw Error('未知控制台请求');
      const base=await queued('state',projectArgs('state',{},args.repoPath));
      capabilities=new Set(base.capabilities);
      const [jobsRes,trees,history]=await Promise.all([
        queued('active_jobs_poll',projectArgs('active_jobs_poll',{},args.repoPath)).catch(()=>({jobs:null})),
        queued('recent_worktrees').catch(()=>({items:[]})),base.recentHistory?{rows:base.recentHistory}:queued('history_query',{pageSize:3}).catch(()=>({rows:[]})),
      ]);
      return {...base,recentWorktrees:trees.items,recentHistory:history.rows,handoffCards:base.handoffCards.slice().reverse(),activeJobs:jobsRes.jobs??null,diffPreview:null};
    },
    canSendMessage:()=>false,sendMessage:copyChatCommand,getHostContext,
    onHostContextChanged:fn=>media.addEventListener('change',()=>fn(getHostContext())),
    onToolInput(fn){
      const args={};
      if(['pipeline','prompts','monitor','usage'].includes(tab))args.tab=tab;
      if(worktreePath)args.worktreePath=worktreePath;
      if(Object.keys(args).length)fn({arguments:args});
    },
    onToolResult(){},
  };
}
boot(createWebTransport());
