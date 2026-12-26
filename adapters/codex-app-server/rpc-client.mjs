import {EventEmitter} from 'node:events';
import {startProcess} from '../adapter-contract.mjs';
// 只剥离父桌面的会话元数据，不清除 CODEX_HOME、API 密钥或用户配置。
const DESKTOP_SESSION_ENV=new Set([
  'CODEX_WINDOWS_REGISTERED_CORE','CODEX_THREAD_ID','CODEX_SESSION_ID','CODEX_TOOL_CALL_ID',
  'CODEX_CI','CODEX_SHELL','CODEX_PERMISSION_PROFILE','CODEX_INTERNAL_ORIGINATOR_OVERRIDE',
  'CODEX_TASK_WORKSPACE_VERIFYING_IDENTITY','CODEX_APP_TOOLS_PIPE_PATH','CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY',
]);
class RpcTimeout extends Error {}
export class RpcClient extends EventEmitter {
 constructor(child,{timeout=30000}={}){super();this.child=child;this.timeout=timeout;this.pending=new Map();this.seq=0;let text='';child.stdout.setEncoding('utf8');
  child.stdout.on('data',s=>{text+=s;for(;;){const n=text.indexOf('\n');if(n<0)break;const line=text.slice(0,n).trim();text=text.slice(n+1);if(!line)continue;try{if(line.length>8*2**20)throw Error('Oversized RPC frame');this.receive(JSON.parse(line))}catch(e){this.fail(e);return}}if(text.length>8*2**20)this.fail(Error('Oversized RPC frame'))});
  child.stderr.resume();child.once('error',e=>this.fail(e));child.once('close',()=>this.fail(Error('app-server disconnected')));child.stdin.on('error',e=>this.fail(e));}
 static async open(bin,{start=startProcess,windowsSandbox,retryInitialize=false,signal,...opts}={}){
   const prefix=windowsSandbox&&/^[a-z_-]+$/i.test(windowsSandbox)?['-c',`windows.sandbox=${windowsSandbox}`]:[];
   const env={...process.env,...(opts.env??{}),WARP_WORKER:'1'};
   for(const key of Object.keys(env))if(DESKTOP_SESSION_ENV.has(process.platform==='win32'?key.toUpperCase():key))delete env[key];
   // Only this handshake is safe to repeat. No thread or turn is created until open() returns.
   for(let attempt=0;;attempt++){
     signal?.throwIfAborted();
     const c=new RpcClient(start(bin,[...prefix,'app-server','--listen','stdio://'],{env}),opts);
     try{
       await c.call('initialize',{clientInfo:{name:'agy_bridge',title:'AGY Bridge',version:'1.0'},capabilities:{experimentalApi:true}});
       signal?.throwIfAborted();
       c.send({method:'initialized'});
       return c;
     }catch(e){
       c.close();
       if(!retryInitialize||attempt>=2||signal?.aborted||!(e instanceof RpcTimeout))throw e;
     }
   }
 }
 send(m){if(this.dead)throw this.dead;this.child.stdin.write(JSON.stringify(m)+'\n')}
 receive(m){if(m.method){if(m.id!=null){this.send({id:m.id,error:{code:-32601,message:'Interactive requests are not approved by this adapter'}});return}this.emit('notification',m);return}
 const waiter=this.pending.get(m.id);if(!waiter)return;this.pending.delete(m.id);clearTimeout(waiter.timer);m.error?waiter.no(Object.assign(Error(m.error.message),{rpcRejected:true})):waiter.ok(m.result)}
 call(method,params={}){return new Promise((ok,no)=>{if(this.dead)return no(this.dead);const id=++this.seq;const timer=setTimeout(()=>{this.pending.delete(id);no(new RpcTimeout(`RPC response timed out: ${method}`))},this.timeout);this.pending.set(id,{ok,no,timer});try{this.send({id,method,params})}catch(e){this.pending.delete(id);clearTimeout(timer);no(e)}})}
 fail(e){if(this.dead)return;this.dead=e;for(const p of this.pending.values()){clearTimeout(p.timer);p.no(e)}this.pending.clear();this.emit('disconnect',e);this.child.kill()}
 close(){this.fail(Error('app-server closed'))}
}
