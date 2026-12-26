import {canonicalRepoKey,resolveRepoIdentity} from './execution-route.mjs';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readdir,open} from 'node:fs/promises';
import {appendRecord,readLog} from './handoff-board.mjs';
import {withLock,safeId} from './task-store.mjs';
import {redactData} from './redactor.mjs';
// Under the writer mutex, check just the final byte so appending stays O(1) in log size.
async function verifyTail(file){
  let handle;try {handle=await open(file,'r');}catch(e){if(e.code==='ENOENT')return;throw e;}
  try {const {size}=await handle.stat();if(size){const byte=Buffer.alloc(1);await handle.read(byte,0,1,size-1);if(byte[0]!==10)throw Error('Incomplete ledger tail; reconcile before appending');}}
  finally {await handle.close();}
}
export class RunLedger {
  constructor(home){this.dir=join(home,'runs');}
  append(runId,event){const file=join(this.dir,safeId(runId)+'.jsonl');
    return withLock(file+'.lock',async()=>{await verifyTail(file); await appendRecord(file,redactData({...event,runId,at:event.at??new Date().toISOString()}));});}
  async findBuilderDispatch({repoPath,since=0,agent,routeId,batchId}={}){
    const keys=new Map();const identity=p=>{if(!keys.has(p))keys.set(p,resolveRepoIdentity(p));return keys.get(p)};
    const key=repoPath&&await identity(repoPath);let latest=null,latestAt=-Infinity;
    for await(const [,rows] of this.records())for(const e of rows){
      if(e.type!=='dispatch'||e.role!=='builder'||(agent&&agent!=='host'&&e.agent!==agent))continue;
      const at=Date.parse(e.at);if(!(at>=since&&at>=latestAt))continue;
      if(routeId!==undefined&&e.routeId!==routeId)continue;
      if(batchId!==undefined&&e.batchId!==batchId)continue;
      if(key&&(!e.repoPath||await identity(e.repoPath)!==key))continue;
      latest=e;latestAt=at;
    }
    return latest;
  }
  async findReviewReceipt(query){
    const q=typeof query==='string'?{treeHash:query}:query;
    if(!q?.treeHash)return null;
    const normRepo=p=>p?canonicalRepoKey(p):null;
    const targetRepo=normRepo(q.repoPath);
    let latest=null,seq=0,latestSeq=-1;
    for await(const [,rows] of this.records())for(const e of rows){
      seq++;
      if(e.type!=='review_receipt'||e.treeHash!==q.treeHash)continue;
      if(q.baseTreeHash!==undefined&&e.baseTreeHash!==q.baseTreeHash)continue;
      if(targetRepo&&normRepo(e.repoPath)!==targetRepo)continue;
      if(!latest||e.at>latest.at||(e.at===latest.at&&seq>latestSeq)){latest=e;latestSeq=seq}
    }
    return latest;
  }
  async *records(){
    let names;try{names=await readdir(this.dir)}catch(e){if(e.code==='ENOENT')return;throw e}
    for(const name of names.filter(n=>n.endsWith('.jsonl'))){const file=join(this.dir,name);yield [name,await withLock(file+'.lock',()=>readLog(file))]}
  }
  async weeklyReview(slots=[],options={}){
    // Historical positional-clock overload retains its exact legacy shape.
    const legacy=typeof options==='number',now=legacy?options:Date.now(),repoPath=options.repoPath;
    const guardStats={directCount:0,reviewedCount:0,waivedCount:0,unregisteredCount:repoPath?0:null,collabSuggested:0,collabAccepted:0,collabDismissed:0},registered=new Map();
    const repoKeys=new Map();
    const identity=p=>{if(!repoKeys.has(p))repoKeys.set(p,resolveRepoIdentity(p));return repoKeys.get(p);};
    const project=repoPath?await identity(repoPath):null;
    const counts=new Map(slots.map(s=>[s,0])),runs=new Map();let reworkCount=0,durationMs=0;
    for await(const [name,rows] of this.records()){
      const dispatchRepo=project?rows.find(e=>e.type==='dispatch'&&e.repoPath)?.repoPath:null;
      const seen=new Set(); for(const e of rows){const t=Date.parse(e.at);if(!(t>=now-7*86400000&&t<=now))continue;
        const source=e.repoPath??dispatchRepo;
        if(project&&(!source||await identity(source)!==project))continue;
        if(e.type==='route'){
          if(['direct','reviewed','waived'].includes(e.route)){
            guardStats[e.route+'Count']++;registered.set(e.treeHash,(registered.get(e.treeHash)??0)+1);
          }continue;
        }
        if(e.type==='review_receipt')continue;
        if(e.type==='collab_advice'){const key={suggested:'collabSuggested',accepted:'collabAccepted',dismissed:'collabDismissed'}[e.decision];if(key)guardStats[key]++;continue}
        runs.set(name,true);if(e.type==='stage'&&e.slot)seen.add(e.slot);if(e.type==='rework')reworkCount++;
        if(e.type==='stage'&&Number.isFinite(e.durationMs)&&e.durationMs>=0)durationMs+=e.durationMs;
      }for(const s of seen)counts.set(s,(counts.get(s)??0)+1);
    }
    if(repoPath)try{const {stdout}=await promisify(execFile)('git',['-C',repoPath,'log','--since=7 days ago','--format=%T'],{windowsHide:true,timeout:5000});
      for(const hash of stdout.trim().split(/\s+/).filter(Boolean)){const n=registered.get(hash)??0;if(n)registered.set(hash,n-1);else guardStats.unregisteredCount++}
    }catch{guardStats.unregisteredCount=null}
    return {...(legacy?{}:{guardStats}),runs:runs.size,reworkCount,durationMs,stageHitRate:Object.fromEntries([...counts].map(([s,n])=>[s,runs.size?n/runs.size:0])),unusedSlots:slots.filter(s=>!counts.get(s))};
  }
}
