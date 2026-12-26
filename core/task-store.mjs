import {mkdir, readFile, writeFile, rename, unlink, rmdir, readdir, stat, open} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {hostname} from 'node:os';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

export async function atomicJson(path,value) {
  await mkdir(dirname(path),{recursive:true});
  const tmp=`${path}.${randomUUID()}.tmp`, data=JSON.stringify(value,null,2)+'\n';
  try {
    const f=await open(tmp,'wx',0o600);
    try {await f.writeFile(data); await f.sync();} finally {await f.close();}
    for(let n=0;;n++) try {await rename(tmp,path); break;} catch(e) {
      if(n===5 || !['EPERM','EBUSY'].includes(e.code)) throw e; await delay(10*2**n);
    }
  } finally {await unlink(tmp).catch(e=>{if(e.code!=='ENOENT') throw e;});}
}
export async function readJson(path,missing=null) {
  try {return JSON.parse((await readFile(path,'utf8')).replace(/^\uFEFF/,''));}
  catch(e){if(e.code==='ENOENT') return missing; throw e;}
}
const contention=e=>['ENOENT','EEXIST','ENOTEMPTY','EBUSY','EACCES','EPERM'].includes(e.code);
const host=hostname();
// Never recursively delete the public lock. Publish a *nonempty* directory;
// generation-specific marker names prevent a delayed reaper unlinking a new owner.
async function inspect(path,{now,ttlMs,probe}) {
  const files=await readdir(path);
  if(!files.length) return {stale:now()-(await stat(path)).mtimeMs>=ttlMs,detail:'empty lock'};
  if(files.length!==1 || !/^owner(?:-[\da-f-]{36})?\.json$/i.test(files[0])) throw Error('Unrecognized lock contents; retained');
  const marker=join(path,files[0]), owner=JSON.parse(await readFile(marker,'utf8'));
  const age=now()-new Date(owner.createdAt).getTime(), detail=JSON.stringify(owner);
  if(!Number.isFinite(age)||!Number.isSafeInteger(owner.pid)||owner.pid<=0||!owner.host) throw Error(`Invalid lock; retained: ${detail}`);
  if(owner.host.toLowerCase()!==host.toLowerCase()) throw Error(`Foreign lock retained: ${detail}`);
  try {probe(owner.pid);} catch(e) {
    if(e.code==='ESRCH') return {stale:age>=1000,marker,detail};
    throw Error(`Lock PID unverifiable; retained: ${detail}`,{cause:e});
  }
  if(age>=ttlMs) throw Error(`Task still running; lock retained: ${detail}`);
  return {stale:false,detail};
}
export class LockBusyError extends Error {
  name='LockBusyError';
}
export async function withLock(path,fn,{ttlMs=60000,waitMs=5000,now=Date.now,probe=pid=>process.kill(pid,0)}={}) {
  await mkdir(dirname(path),{recursive:true});
  const token=randomUUID(), marker=`owner-${token}.json`, staging=`${path}.pending-${token}`;
  await mkdir(staging); let acquired=false;
  try {
    await writeFile(join(staging,marker),JSON.stringify({pid:process.pid,host,createdAt:new Date(now()).toISOString()}),{flag:'wx'});
    const end=Date.now()+waitMs;
    for(;;){
      let state;
      try {state=await inspect(path,{now,ttlMs,probe});} catch(e){if(['EPERM','EBUSY','EACCES'].includes(e.code)) state={stale:false,detail:'lock changing or inaccessible'}; else if(e.code!=='ENOENT') throw e;}
      if(state?.stale){
        try {if(state.marker) await unlink(state.marker); await rmdir(path);} catch(e){if(!contention(e)) throw e;}
      }
      if(!state || state.stale) try {await rename(staging,path); acquired=true; break;} catch(e){if(!contention(e)) throw e;}
      if(Date.now()>=end) throw new LockBusyError(`Lock busy: ${state?.detail??path}`);
      await delay(12+Math.random()*15);
    }
    return await fn();
  } finally {
    const dir=acquired?path:staging;
    await unlink(join(dir,marker)).catch(e=>{if(e.code!=='ENOENT') throw e;});
    await rmdir(dir).catch(e=>{if(!['ENOENT','EEXIST','ENOTEMPTY'].includes(e.code)) throw e;});
  }
}
export function safeId(id){
  if(typeof id!=='string'|| !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || /^(?:index|con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id)) throw Error('Invalid file identifier'); return id;
}
export class TaskStore {
  constructor(home){this.dir=join(home,'tasks'); this.lock=join(this.dir,'.lock'); this.index=join(this.dir,'index.json');}
  file(id){return join(this.dir,safeId(id)+'.json');}
  // Pending write in the index is a redo record. Recover before any read or write.
  async transaction(fn){return withLock(this.lock,async()=>{
    const idx=await readJson(this.index,{children:{},pending:null});
    if(idx.pending){await atomicJson(this.file(idx.pending.id),idx.pending); idx.pending=null; await atomicJson(this.index,idx);}
    return fn(idx);
  });}
  async readTask(id){const row=await readJson(this.file(id));if(row&&row.id!==id)throw Error('Task identifier aliases an existing file');return row;}
  get(id){return this.transaction(()=>this.readTask(id));}
  activeTasks(){return this.transaction(async()=>{
    const active=[];
    for(const f of await readdir(this.dir,{withFileTypes:true})){
      if(!f.isFile()||!f.name.endsWith('.json')||f.name==='index.json')continue;
      const row=await this.readTask(f.name.slice(0,-5));
      if(row&&['submitted','running','needsInput'].includes(row.status))active.push(row);
    }
    return active;
  });}
  successor(id){return this.transaction(idx=>idx.children[':'+safeId(id)]??null);}
  put(task){return this.transaction(async idx=>{
    const path=this.file(task.id), previous=await this.readTask(task.id), parent=task.parentTaskId??null;
    if(previous && (previous.parentTaskId??null)!==parent) throw Error('Immutable parent');
    if(parent!==null){ const key=':'+safeId(parent);
      if(parent===task.id || !await this.readTask(parent)) throw Error('Invalid parent');
      if(idx.children[key] && idx.children[key]!==task.id) throw Error('Successor already exists'); idx.children[key]=task.id;
    }
    idx.pending=task; await atomicJson(this.index,idx); await atomicJson(path,task); idx.pending=null; await atomicJson(this.index,idx); return task;
  });}
}
