import {readdir,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {atomicJson,readJson,safeId,withLock} from './task-store.mjs';
import {isProcessAlive} from './worker-guard.mjs';
import {redact} from './redactor.mjs';

const file=(home,id)=>join(home,'activity',safeId(id)+'.json');
const text=value=>value==null?null:redact(value);
const remove=p=>unlink(p).catch(e=>{if(e.code!=='ENOENT')throw e;});
function normalize(e){
  const now=Date.now(),id=safeId(e.id);
  return {id,jobId:text(e.jobId)??id,agent:text(e.agent),kind:e.kind==='master'?'master':'worker',title:redact(e.title??'').slice(0,64),
    slot:text(e.slot),model:text(e.model),scope:text(e.scope),...(e.projectKey!=null?{projectKey:e.projectKey}:{}),runId:text(e.runId),status:text(e.status??'running'),pid:e.pid??process.pid,
    startedAt:e.startedAt??now,updatedAt:e.updatedAt??now,ttlMs:e.ttlMs??120000,canCancel:e.canCancel===true,cancelHint:text(e.cancelHint)};
}
export async function writeActivity(home,entry){
  const row=normalize(entry),p=file(home,row.id);
  return withLock(p+'.lock',async()=>{await atomicJson(p,row);return row;});
}
export async function heartbeatActivity(home,id,patch={}){
  const p=file(home,id);
  return withLock(p+'.lock',async()=>{
    const old=await readJson(p);if(!old)return null;
    const row=normalize({...old,...patch,id,startedAt:old.startedAt,updatedAt:Date.now()});
    await atomicJson(p,row);return row;
  });
}
export async function clearActivity(home,id){
  const p=file(home,id);await withLock(p+'.lock',()=>remove(p));
}
export async function scanActivities(home,{now=Date.now(),alive=isProcessAlive,pruneExpired=true}={}){
  const dir=join(home,'activity'),active=[],stale=[];
  const entries=await readdir(dir,{withFileTypes:true}).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
  const expired=r=>(Number.isInteger(r.pid)&&r.pid>0&&!alive(r.pid))||((r.ttlMs??120000)>0&&now-r.updatedAt>(r.ttlMs??120000));
  for(const f of entries){
    if(!f.isFile()||!f.name.endsWith('.json'))continue;
    const id=f.name.slice(0,-5),p=join(dir,f.name);
    async function inspect(locked){
      const r=await readJson(p);if(!r||r.id!==id)return;
      if(!expired(r)){active.push(r);return;}
      if(pruneExpired&&!locked)return withLock(p+'.lock',()=>inspect(true));
      if(pruneExpired)await remove(p);stale.push(id);
    }
    try{await inspect(false);}catch(e){if(!(e instanceof SyntaxError)&&e.code!=='ENOENT')throw e;}
  }
  active.sort((a,b)=>(b.kind==='master')-(a.kind==='master')||b.startedAt-a.startedAt);
  return {active,stale};
}
export async function listActivities(home,options){return (await scanActivities(home,options)).active;}
