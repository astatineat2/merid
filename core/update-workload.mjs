import {readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {readJson} from './task-store.mjs';

const missing=Symbol('missing');
const timestamp=value=>typeof value==='number'?value:Date.parse(value);

export async function readUpdateWorkload({adapters,stateHome,now=Date.now()}) {
  const checkedAt=typeof now==='function'?now():now;
  const jobs=new Set(),failed=new Set(),tasks=new Map();
  let workflowCount=0,uncertainCount=0;

  for(const name of ['codex','claude','dsh','agy']) {
    for(const [id,row] of adapters?.[name]?.jobs?.rows??[]) {
      if(row.status==='running') jobs.add(row.jobId??id);
    }
  }

  async function read(source,file,consume) {
    try {
      const value=await readJson(join(stateHome,file),missing);
      if(value!==missing) consume(value);
    } catch {failed.add(source);}
  }
  async function rowsIn(dir,consume) {
    let files;
    try {files=await readdir(join(stateHome,dir),{withFileTypes:true});}
    catch(error) {if(error.code!=='ENOENT') failed.add(dir);return;}
    for(const file of files) {
      if(!file.name.endsWith('.json')||dir==='tasks'&&file.name==='index.json') continue;
      if(!file.isFile()) {failed.add(dir);continue;}
      const id=file.name.slice(0,-5);
      await read(dir,join(dir,file.name),row=>consume(row,id));
    }
  }
  function activity(row,id) {
    if(typeof row?.status!=='string') {failed.add('activity');return;}
    if(row.status!=='running') return;
    const ttl=row.ttlMs??120000;
    const expiry=row.expiresAt!=null?timestamp(row.expiresAt):timestamp(row.updatedAt??row.startedAt)+ttl;
    if(row.expiresAt!=null||ttl>0) {
      if(!Number.isFinite(expiry)) {failed.add('activity');return;}
      if(expiry<=checkedAt) return;
    }
    jobs.add(row.jobId??row.id??id);
  }
  await read('activity','activity.json',value=>{
    const rows=Array.isArray(value)?value:value.entries??value.items??value.active??value;
    if(!rows||typeof rows!=='object') {failed.add('activity');return;}
    for(const [id,row] of Object.entries(rows)) activity(row,id);
  });
  await rowsIn('activity',activity);

  const rank=s=>['submitted','running','needsInput'].includes(s)?3:s==='unknownSubmission'?2:1;
  function task(row,id) {
    if(!id||row?.id!==id||typeof row.status!=='string') {failed.add('tasks');return;}
    const prev=tasks.get(id);
    if(!prev||rank(row.status)>rank(prev)) tasks.set(id,row.status);
  }
  await read('tasks','tasks/index.json',index=>{
    if(!index||typeof index!=='object'||Array.isArray(index)) {failed.add('tasks');return;}
    if(index.pending!=null) task(index.pending,index.pending.id);
  });
  await rowsIn('tasks',task);
  for(const [id,status] of tasks) {
    if(['submitted','running','needsInput'].includes(status)) jobs.add(id);
    if(status==='unknownSubmission') uncertainCount++;
  }
  await read('workflows','workflow-runs/index.json',rows=>{
    if(!Array.isArray(rows)) {failed.add('workflows');return;}
    for(const row of rows) {
      if(typeof row?.status!=='string') failed.add('workflows');
      if(row?.status==='running'||row?.status==='blocked') workflowCount++;
    }
  });
  const jobCount=jobs.size, activeCount=jobCount+workflowCount;
  const state=activeCount?'active':failed.size||uncertainCount?'unknown':'clear';
  return {state,activeCount,jobCount,workflowCount,uncertainCount,failedSources:[...failed],checkedAt};
}
