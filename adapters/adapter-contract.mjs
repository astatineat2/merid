import {spawn,execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {readJson} from '../core/task-store.mjs';
import {redact} from '../core/redactor.mjs';
let warnedConfigConflict=false;
export function resolveConfigDir({configDir,env=process.env,root=resolve(import.meta.dirname,'..')}={}){
  if(configDir)return resolve(configDir);
  const current=env.MERID_CONFIG_DIR,legacy=env.WARP_CONFIG_DIR;
  if(!warnedConfigConflict&&current&&legacy&&resolve(current)!==resolve(legacy)){
    warnedConfigConflict=true;
    process.stderr.write('Merid: MERID_CONFIG_DIR 与 WARP_CONFIG_DIR 指向不同目录，使用 MERID_CONFIG_DIR。\n');
  }
  return resolve(current||legacy||join(root,'config'));
}
export function configDirEnv(dir,baseEnv=process.env){
  return {...baseEnv,MERID_CONFIG_DIR:dir,WARP_CONFIG_DIR:dir};
}
export const configPath=join(resolveConfigDir(),'config.json');
export async function localConfig(path=configPath){return await readJson(path,{})}
export function stateHome(config={},userHome=homedir()){const value=config.stateHome||'~/.local/state/agent-orchestrator';return value.startsWith('~/')?join(userHome,value.slice(2)):resolve(value)}
export class NotInstalledError extends Error {constructor(message){super(message);this.name='NotInstalledError'}}
/** Host passes an authorized scope ID to run(scope, request), status(scope, jobId),
 * and cancel(scope, jobId). health()/models() are read-only. A running receipt is
 * a polling handle; answered is not successVerified. Optional methods are advertised. */
export class AgentAdapter {
  constructor(name,capabilities={}){this.capabilities=Object.freeze({name,run:true,status:true,cancel:false,models:false,health:true,...capabilities})}
  async models(){return []} async cancel(){return {supported:false}} async health(){return {available:false}}
  async run(){throw Error('run not implemented')} async status(){throw Error('Unknown job')}
}
export function seconds(v=120){if(!Number.isFinite(v)||v<0)throw Error('Invalid syncWaitSec');return Math.min(v,150)}
export async function softWait(promise,sec,onTimeout){let timer;try{return await Promise.race([promise,new Promise(ok=>{timer=setTimeout(()=>ok(onTimeout()),seconds(sec)*1000)})])}finally{clearTimeout(timer)}}
// Windows batch launchers need cmd.exe. Only fixed/safe arguments may cross that boundary;
// prompts and other free-form data travel over stdin, never through cmd expansion.
export function startProcess(bin,args,options={}){
  const opts={stdio:['pipe','pipe','pipe'],windowsHide:true,...options,shell:false};
  if(process.platform==='win32'&&/\.(cmd|bat)$/i.test(bin)){
    if([bin,...args].some(x=>typeof x!=='string'||/["%!^&|<>\r\n\0]/.test(x)))throw Error('Unsafe Windows launcher argument');
    const wrapper=spawn(process.env.ComSpec||'cmd.exe',['/d','/v:off','/s','/c','"'+[bin,...args].map(s=>'"'+s+'"').join(' ')+'"'],{...opts,windowsVerbatimArguments:true});
    // Terminating only cmd.exe would orphan its headless worker on Windows.
    wrapper.stopTree=()=>{if(!wrapper.pid||wrapper.exitCode!==null)return false;execFile('taskkill.exe',['/pid',String(wrapper.pid),'/t','/f'],{windowsHide:true,timeout:5000},()=>{});return true};return wrapper;
  }return spawn(bin,args,opts);
}
export async function capture(bin,args,{start=startProcess,timeout=5000,input='',cwd,env,onChild,maxOutput=2**20}={}){
  const child=start(bin,args,{...(cwd?{cwd}:{}),...(env?{env}:{})});onChild?.(child);return new Promise((ok,no)=>{let stdout='',stderr='',timer;const stop=e=>{clearTimeout(timer);no(e)};
    child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');child.stdout.on('data',s=>{stdout+=s;if(stdout.length>maxOutput){child.kill();stop(Error('Probe output too large'))}});child.stderr.on('data',s=>{stderr=(stderr+s).slice(-8192)});
    child.once('error',stop);child.once('close',code=>{clearTimeout(timer);code===0?ok(stdout):no(Object.assign(Error(redact(stderr||`Exit ${code}`)),{exitCode:code}))});child.stdin.on('error',()=>{});
    timer=setTimeout(()=>{(child.stopTree??child.kill).call(child);stop(Error('Probe timed out'))},timeout);child.stdin.end(input);
  });
}
export class Jobs {
  constructor(){this.rows=new Map()}
  begin(scope,jobId=randomUUID()){if(typeof scope!=='string'||!scope.trim())throw Error('Explicit scope required');let finish;const done=new Promise(ok=>{finish=ok});const row={jobId,scope,status:'running',trace:[],done,finish};this.rows.set(row.jobId,row);return row}
  get(scope,id){const r=this.rows.get(id);if(!r||r.scope!==scope)throw Error('Unknown scoped job');return r}
  view(r,{offset=0,limit=50}={}){if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1)throw Error('Invalid trace page');const end=Math.min(offset+Math.min(limit,100),r.trace.length);return {jobId:r.jobId,...(r.slotIndex!=null?{slotIndex:r.slotIndex,worktreePath:r.worktreePath}:{}),threadId:r.threadId,turnId:r.turnId,...(r.sessionId!==undefined?{sessionId:r.sessionId}:{}),...(r.observedModel!==undefined?{observedModel:r.observedModel}:{}),...(r.costUsd!==undefined?{costUsd:r.costUsd}:{}),status:r.status,answer:r.answer,error:r.error,successVerified:false,trace:r.trace.slice(offset,end),nextOffset:end<r.trace.length?end:null}}
  end(r,status,fields={}){if(r.status!=='running')return;Object.assign(r,fields,{status});r.finish()}
  async poll(r,wait=0,page){if(r.status==='running'&&wait)await softWait(r.done,wait,()=>null);return this.view(r,page)}
}
