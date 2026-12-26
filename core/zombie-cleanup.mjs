import {lstat,readdir,readFile,rename,rmdir,unlink,writeFile} from 'node:fs/promises';
import {join,relative} from 'node:path';
import {randomUUID} from 'node:crypto';
import {hostname} from 'node:os';
import {atomicJson,readJson,withLock} from './task-store.mjs';
import {isProcessAlive,workerLive} from './worker-guard.mjs';
import {scanActivities} from './activity-board.mjs';

export const DEFAULT_HARD_LIMITS=Object.freeze({maxRounds:6,maxDurationSec:1800,maxToolCalls:200});
export function evaluateHardLimits(metrics={},limits=DEFAULT_HARD_LIMITS){
  for(const [key,limitName] of [['rounds','maxRounds'],['durationSec','maxDurationSec'],['toolCalls','maxToolCalls']]){
    const current=metrics[key],max=limits[limitName];
    if(Number.isFinite(current)&&Number.isFinite(max)&&current>max)return {exceeded:true,reason:`${key} > ${limitName}`,limitName,current,max};
  }
  return {exceeded:false,reason:null,limitName:null,current:null,max:null};
}
async function ownerState(file,alive){
  const s=await lstat(file);if(!s.isFile()||s.size>4096)return 'unknown';
  const raw=(await readFile(file,'utf8')).trim();if(!raw)return 'unknown';
  let owner;try{owner=JSON.parse(raw);}catch{owner=/^\d+$/.test(raw)?Number(raw):null;}
  const value=owner&&typeof owner==='object'?owner.pid:owner,pid=typeof value==='string'&&/^\d+$/.test(value)?Number(value):value;
  if(!Number.isInteger(pid)||pid<=0)return 'unknown';
  if(owner?.host&&String(owner.host).toLowerCase()!==hostname().toLowerCase())return 'live';
  return alive(pid)?'live':'dead';
}
async function inspectLock(p,isDir,alive,ownPin){
  if(!isDir)return (await ownerState(p,alive))==='dead'?{stale:true,files:[]}:{stale:false};
  const entries=(await readdir(p)).filter(f=>f!==ownPin);
  if(!entries.length)return {stale:false};
  let sawDead=false;
  for(const f of entries){
    if(/^\.reaping-[\da-f-]+$/i.test(f)){if((await ownerState(join(p,f),alive))!=='dead')return {stale:false};continue;}
    if(!/^(?:pid|owner(?:-[\da-f-]+)?\.json)$/i.test(f))return {stale:false};
    if((await ownerState(join(p,f),alive))!=='dead')return {stale:false};
    sawDead=true;
  }
  return sawDead?{stale:true,files:entries}:{stale:false};
}
export async function cleanupZombies(home,{now=Date.now(),alive=isProcessAlive,dryRun=false,staleLockMs=120000}={}){
  const run=async()=>{
  const removedLocks=[],prunedWorkers=[];
  async function scan(dir){
    for(const f of await readdir(dir,{withFileTypes:true}).catch(e=>{if(e.code==='ENOENT')return [];throw e;})){
      const p=join(dir,f.name);
      if((f.name.startsWith('.')&&f.name!=='.lock')||f.name==='node_modules'||(dir===home&&f.name==='zombie-cleanup.lock'))continue;
      if(!f.name.endsWith('.lock')){if(dir===home&&f.isDirectory())await scan(p);continue;}
      if(!f.isDirectory()&&!f.isFile())continue;
      try{
        const s=await lstat(p),isDir=s.isDirectory();
        if((!isDir&&!s.isFile())||now-s.mtimeMs<=staleLockMs)continue;
        const first=await inspectLock(p,isDir,alive);
        if(!first.stale)continue;
        if(!dryRun&&isDir){
          const tag='.reaping-'+randomUUID(),pin=join(p,tag),retired=p+tag+'.lock';
          await writeFile(pin,String(process.pid),{flag:'wx'});
          let files=[];
          try{
            const current=await lstat(p);
            const second=current.ino===s.ino?await inspectLock(p,true,alive,tag):{stale:false};
            if(!second.stale)continue;
            files=second.files;
            await rename(p,retired);
          }finally{await unlink(pin).catch(e=>{if(e.code!=='ENOENT')throw e;});}
          await unlink(join(retired,tag)).catch(e=>{if(e.code!=='ENOENT')throw e;});
          for(const name of files)await unlink(join(retired,name)).catch(e=>{if(e.code!=='ENOENT')throw e;});
          await rmdir(retired);
        }else if(!dryRun){
          const current=await lstat(p);
          if(current.ino!==s.ino||current.mtimeMs!==s.mtimeMs||(await ownerState(p,alive))!=='dead')continue;
          await unlink(p);
        }
        removedLocks.push(relative(home,p));
      }catch(e){if(!['ENOENT','ENOTDIR','EEXIST','ENOTEMPTY'].includes(e.code))throw e;}
    }
  }
  await scan(home);
  const path=join(home,'active-workers.json');
  const dead=w=>!workerLive(w,alive);
  async function prune(raw){
    const workers=raw?.workers?.filter(w=>{if(!dead(w))return true;if(Number.isInteger(w?.pid))prunedWorkers.push(w.pid);return false;});
    if(!dryRun&&workers.length!==raw.workers.length)await atomicJson(path,{...raw,workers});
  }
  const raw=await readJson(path);
  if(Array.isArray(raw?.workers)&&raw.workers.some(dead)){
    if(dryRun)await prune(raw);else await withLock(join(home,'active-workers.lock'),async()=>prune(await readJson(path)));
  }
  const {stale:prunedActivities}=await scanActivities(home,{now,alive,pruneExpired:!dryRun});
  return {dryRun,removedLocks,prunedWorkers,prunedActivities,checkedAt:now};
  };
  return dryRun?run():withLock(join(home,'zombie-cleanup.lock'),run);
}
