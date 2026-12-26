import {atomicJson,readJson,withLock} from '../core/task-store.mjs';
import {effortReceipt,isEffortRejection,validateEffort} from '../core/effort.mjs';
import {resolveWorkspaceLayout,ensureSafeDir} from '../core/workspace-layout.mjs';
import {safeWriteTaskArchive} from '../core/archive-writer.mjs';
import {mkdtempDisposable,readFile,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {dispatchIdentity} from '../core/execution-route.mjs';
import {AgentAdapter,Jobs,NotInstalledError,startProcess,stateHome,seconds} from './adapter-contract.mjs';import {locateBinary} from './codex-app-server/binary-locator.mjs';import {assessAnswer} from '../core/verifier.mjs';import {RunLedger} from '../core/run-ledger.mjs';import {redact} from '../core/redactor.mjs';
// DSH 0.2.2: text/thinking/tool_result are intermediate; only final.text is the answer.
export function parseDshEvent(e){
 if(!e||typeof e.type!=='string')throw Error('Invalid DSH event');
 const error=e.type==='error'||(e.type==='final'&&['error','failed'].includes(e.reason));
 return {type:e.type,text:e.type==='final'&&typeof e.text==='string'?e.text:null,
   error:error?String(e.error?.message??e.message??'DSH failure'):null};
}
function unquoteYaml(v){
 const s=String(v??'').trim();
 if(!s||/^!|^\$\{|^[{\[]/.test(s))return null;
 if(s.startsWith("'")&&s.endsWith("'"))return s.slice(1,-1).replace(/''/g,"'")||null;
 if(s.startsWith('"')&&s.endsWith('"')){try{const p=JSON.parse(s);return typeof p==='string'&&p?p:null;}catch{return null;}}
 return s.replace(/\s+#.*$/,'').trim()||null;
}
export function parseDshDumpDefaultModel(dumpText){
 const lines=String(dumpText??'').replace(/\r\n/g,'\n').split('\n');
 for(let i=0;i<lines.length;i++){
   const m=/^([ \t]*)-\s+id:\s*['"]?agent-default-model['"]?\s*$/.exec(lines[i]);
   if(!m)continue;
   const itemIndent=m[1].length;
   const block=[];
   for(let j=i+1;j<lines.length;j++){
     if(!lines[j].trim()||/^\s*#/.test(lines[j]))continue;
     const ind=lines[j].match(/^[ \t]*/)[0].length;
     if(ind<=itemIndent)break;
     block.push(lines[j]);
   }
   if(block.some(l=>/^\s*disabled:\s*true\s*$/.test(l)))continue;
   const cfgIdx=block.findIndex(l=>/^\s*config:\s*$/.test(l));
   if(cfgIdx<0)continue;
   const cfgIndent=block[cfgIdx].match(/^[ \t]*/)[0].length;
   let provider=null,model=null;
   for(let k=cfgIdx+1;k<block.length;k++){
     const ind=block[k].match(/^[ \t]*/)[0].length;
     if(ind<=cfgIndent)break;
     const pm=/^\s*provider:\s*(.+)$/.exec(block[k]);if(pm)provider=unquoteYaml(pm[1]);
     const mm=/^\s*model:\s*(.+)$/.exec(block[k]);if(mm)model=unquoteYaml(mm[1]);
   }
   if(provider&&model)return {ok:true,provider,model};
 }
 return {ok:false};
}
export function dumpDshDefaultModel(bin,profile,{start=startProcess,env=process.env,timeoutMs=15000,onChild=null}={}){
 return new Promise(resolve=>{
   let out='',err='',done=false,timer;
   const finish=res=>{if(done)return;done=true;clearTimeout(timer);resolve(res);};
   let child;
   try{child=start(bin,['--profile',profile,'--dump-config'],{env});}
   catch(e){return finish({ok:false,error:e.message});}
   onChild?.(child);
   timer=setTimeout(()=>{try{(child.stopTree??child.kill).call(child);}catch{}finish({ok:false,error:'--dump-config 超时'});},timeoutMs);
   child.stdout?.setEncoding?.('utf8');child.stderr?.setEncoding?.('utf8');
   child.stdout?.on?.('data',s=>{if(out.length<2*1024*1024)out+=s;});
   child.stderr?.on?.('data',s=>{err=(err+s).slice(-1024);});
   child.on?.('error',e=>finish({ok:false,error:e.message}));
   child.once?.('close',code=>{
     if(code!==0)return finish({ok:false,error:err.trim()||`--dump-config 退出码 ${code}`});
     const parsed=parseDshDumpDefaultModel(out);
     finish(parsed.ok?parsed:{ok:false,error:'--dump-config 未包含有效 agent-default-model 配置'});
   });
 });
}
export async function readDshProfileModel(profile,home=homedir()){
 try{
   const raw=await readFile(join(home,'.dsh','profiles',profile,'cordis.patch.yml'),'utf8');
   const idx=raw.indexOf('agent-default-model');if(idx<0)return {};
   const slice=raw.slice(idx,idx+500);
   const provider=/^\s*provider:\s*['"]?([^\s'"#]+)['"]?/m.exec(slice)?.[1];
   const model=/^\s*model:\s*['"]?([^\s'"#]+)['"]?/m.exec(slice)?.[1];
   return {provider,model};
 }catch{return {}}
}
class CliJobs extends Jobs {
  view(row,page){return {...super.view(row,page),...row.receipt,...(row.notSent?{notSent:true}:{})};}
}
export class DshAdapter extends AgentAdapter{
  effortSessions=new Set();
 constructor({config={},locate=locateBinary,start=startProcess,resolveDefaultModel=null,ledger=new RunLedger(stateHome(config))}={}){super('dsh',{cancel:true});Object.assign(this,{config,locate,start,resolveDefaultModel,ledger});this.jobs=new CliJobs();this.sessionFile=join(stateHome(config),'dsh-effort-sessions.json');}
 health(){return this.locate('dsh',{custom:this.config.dshBin})}
 async hasEffortSession(id){
   if(this.effortSessions.has(id))return true;
   const saved=await readJson(this.sessionFile,[]);
   return Array.isArray(saved)&&saved.includes(id);
 }
 async markEffortSession(id,trace=null){
   this.effortSessions.add(id);
   try{
     await withLock(this.sessionFile+'.lock',async()=>{
       const prev=await readJson(this.sessionFile,[]);
       const next=[...new Set([...(Array.isArray(prev)?prev:[]),id])];
       await atomicJson(this.sessionFile,next);
     });
   }catch(e){trace?.push?.({type:'effort_session_persist_error',error:redact(e.message)});}
 }
 async run(scope,{prompt,jobId,signal,role,repoPath,routeId,batchId,model,effort:requested,title,slot,profile='headless',permissionMode='read-only',cwd,gitDir,sessionId,syncWaitSec=120}){
 const effort=validateEffort(requested,'dsh'),wait=seconds(syncWaitSec);
 if(sessionId&&requested===''&&await this.hasEffortSession(sessionId))throw Error('DSH cannot reset effort on resume; start a new session');
 if(!prompt?.trim()||!['headless','worker'].includes(profile)||!/^[-\w]+$/.test(permissionMode))throw Error('Invalid DSH request');
 const binary=await this.health();if(!binary.available)throw new NotInstalledError(binary.nextStep);
 let overlay;
 const args=['--profile',profile,'--json','--permission-mode',permissionMode,'--approval-policy','never',...((gitDir||repoPath)?['--add-dir',gitDir||repoPath]:[]),...(sessionId?['--session-id',sessionId]:[]),'-'];const r=this.jobs.begin(scope,jobId);
 r.receipt=effortReceipt(effort);
 const rawTitle=(typeof title==='string'&&title.trim()?title.trim():prompt.split(/\r?\n/).find(l=>l.trim())||prompt).trim();
 Object.assign(r,{title:redact(rawTitle).slice(0,80),slot:typeof slot==='string'&&slot.trim()?slot.trim():'dsh',model:model??null,started:Date.now()});
 await this.ledger.append(r.jobId,{type:'dispatch',agent:'dsh',...(role?{role}:{}),...await dispatchIdentity(repoPath??(routeId?process.cwd():undefined),{routeId,batchId})});
 let pending='',answer='',err='',stderr='',finished=false;const finish=async(code)=>{if(finished)return;finished=true;if(pending.trim())parse(pending);if(code!==0&&!err&&stderr.trim())err=stderr.trim();const status=r.cancelRequested?'cancelled':code!==0||err?'failed':assessAnswer(answer,{prompt}).status;
 r.receipt=effortReceipt(effort,null,!r.child||(status==='failed'&&isEffortRejection(effort,err)));
 if(slot==='review'){
   const route=this.config.subscriptionRoutes?.dsh;
   const subscription=route?.subscriptionOnly===true&&!!route.poolId;
   Object.assign(r.receipt,{workerStopped:r.closed===true,truncated:!!r.truncated,
     billingSource:subscription?'subscription':Number.isFinite(r.costUsd)?'metered':'unknown',
     sameBillingVerified:subscription&&Array.isArray(route.reviewModels)&&route.reviewModels.includes(model),
     reviewModels:Array.isArray(route?.reviewModels)?route.reviewModels.filter(m=>typeof m==='string'):[]});
 }
 const effSid=r.sessionId??(r.trace.length?sessionId:null);
 if(effort&&effSid&&r.receipt.effortStatus!=='rejected')await this.markEffortSession(effSid,r.trace);
 try{await overlay?.remove();await this.ledger.append(r.jobId,{type:'stage',slot:r.slot,agent:'dsh',status,...(err?{error:redact(err).slice(0,300)}:{}),...r.receipt,observedModel:r.observedModel??null,model:model??null,threadId:r.sessionId??sessionId??null,title:r.title,cwd,costUsd:r.costUsd??null,tokens:r.tokens??null,durationMs:Date.now()-r.started})}catch(e){err=e.message}
 await safeWriteTaskArchive({...r,agent:'dsh',config:this.config,repoPath:repoPath??gitDir,cwd,role,prompt,answer,error:err,status:err?'failed':status,sessionId:r.sessionId??sessionId,durationMs:Date.now()-r.started});
 this.jobs.end(r,err?'failed':status,{answer:redact(answer),error:err?redact(err):undefined})};
 const parse=line=>{if(!line.trim())return;try{const raw=JSON.parse(line);const event=parseDshEvent(raw);if(event.type==='final')r.truncated=['length','max_tokens','max_output_tokens'].includes(raw.finish_reason??raw.stop_reason??raw.reason);r.sessionId=raw.session_id??raw.sessionId??r.sessionId;r.observedModel=raw.model??r.observedModel;r.tokens=raw.usage?.total_tokens??raw.usage?.totalTokens??r.tokens;r.costUsd=raw.cost_usd??r.costUsd;r.trace.push({type:event.type});if(event.text!=null)answer=event.text;if(event.error)err=event.error}catch{err='Malformed DSH NDJSON'}};
 try{
   // DSH headless has no --model switch; @deepseek-ai/dsh-agent-default-model requires both provider and model.
   // Skip overlay when the requested model already matches the profile's default model.
    const childEnv={...process.env,...(this.config.dshHome?{DSH_HOME:join(this.config.dshHome,'.dsh')}:{}),WARP_WORKER:'1'};
    if(effort){
      let provider=this.config.dshProvider??null,resolvedModel=model??null;
      if(!provider||!resolvedModel){
        const eff=await (this.resolveDefaultModel?this.resolveDefaultModel(binary.bin,profile,childEnv):dumpDshDefaultModel(binary.bin,profile,{start:this.start,env:childEnv,onChild:ch=>{r.probeChild=ch;}}));
        r.probeChild=null;
        if(r.cancelRequested){await finish(0);return this.jobs.poll(r,wait);}
        provider??=eff?.provider??null;
        resolvedModel??=eff?.model??null;
        if(!provider||!resolvedModel)throw Error('DSH 无法解析生效的 provider/model，无法应用 effort（未发送）'+(eff?.error?'：'+eff.error:''));
      }
      const entry={id:'agent-default-model',name:'@deepseek-ai/dsh-agent-default-model',config:{provider,model:resolvedModel,reasoningEffort:effort==='none'?'off':effort}};
      overlay=await mkdtempDisposable(join(tmpdir(),'dsh-model-'));
      const path=join(overlay.path,'model.json');
      await writeFile(path,JSON.stringify([entry]),{mode:0o600});
      args.splice(2,0,'--patch',path);
    }else if(model!==undefined){
      const prof=await readDshProfileModel(profile,this.config.dshHome??homedir());
      const provider=this.config.dshProvider??prof.provider;
      if(!(prof.model&&prof.model===model&&!this.config.dshProvider)){
        overlay=await mkdtempDisposable(join(tmpdir(),'dsh-model-'));
        const path=join(overlay.path,'model.json');
        const patchCfg={provider:provider||'deepseek-official',model};
        await writeFile(path,JSON.stringify([{id:'agent-default-model',name:'@deepseek-ai/dsh-agent-default-model',config:patchCfg}]),{mode:0o600});
        args.splice(2,0,'--patch',path);
      }
    }
   if(r.cancelRequested){await finish(0);return this.jobs.poll(r,wait);}
   if(!cwd&&(repoPath||gitDir)){const layout=resolveWorkspaceLayout({repoPath:repoPath??gitDir,config:this.config});cwd=await ensureSafeDir(layout.workspaceRoot,layout.dshDir);}
   if(r.cancelRequested){await finish(0);return this.jobs.poll(r,wait);}
   if(signal?.aborted||r.cancelRequested){r.cancelRequested=true;await finish(0);return this.jobs.poll(r,wait);}
   const c=r.child=this.start(binary.bin,args,{...(cwd?{cwd}:{}),env:childEnv});c.stdout.setEncoding('utf8');c.stderr.setEncoding('utf8');c.stderr.on('data',s=>{stderr=(stderr+s).slice(-4096)});c.stdout.on('data',s=>{pending+=s;const lines=pending.split('\n');pending=lines.pop();for(const l of lines)parse(l);if(pending.length>8*2**20){err='DSH frame too large';c.kill()}});c.on('error',e=>{err=e.message;void finish(1)});c.once('close',code=>{r.closed=true;void finish(code)});c.stdin.on('error',e=>{err=e.message});c.stdin.end(prompt)}catch(e){err=e.message;if(!r.child)r.notSent=true;await finish(1)}return this.jobs.poll(r,wait)}
 status(scope,id,{waitSec=0,...page}={}){return this.jobs.poll(this.jobs.get(scope,id),waitSec,page)}
 async cancel(scope,id){const r=this.jobs.get(scope,id);if(r.status!=='running')return {requested:false};r.cancelRequested=true;const target=r.child??r.probeChild;if(!target)return {requested:true};return {requested:Boolean((target.stopTree??target.kill)?.call(target))}}
}
