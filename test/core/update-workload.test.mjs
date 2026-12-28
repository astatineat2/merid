import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readdir,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {readUpdateWorkload} from '../../core/update-workload.mjs';

async function fixture(t) {
  const stateHome=await mkdtemp(join(tmpdir(),'merid-workload-'));
  t.after(()=>rm(stateHome,{recursive:true,force:true}));
  const put=async(name,value)=>{
    const path=join(stateHome,name);
    await mkdir(dirname(path),{recursive:true});
    await writeFile(path,typeof value==='string'?value:JSON.stringify(value));
  };
  const snapshot=async()=>Promise.all((await readdir(stateHome,{recursive:true})).sort().map(async name=>{
    const path=join(stateHome,name),info=await stat(path);
    return [name,info.mtimeMs,info.isFile()?await readFile(path,'utf8'):null];
  }));
  return {put,snapshot,read:adapters=>readUpdateWorkload({stateHome,adapters,now:1000000})};
}

test('read-only snapshot deduplicates live jobs, leaves expired activity and pending writes intact, reads every workflow',async t=>{
  const {read,put,snapshot}=await fixture(t);
  assert.equal((await read()).state,'clear');
  assert.deepEqual(await snapshot(),[]);
  const adapters=Object.fromEntries(['codex','claude','dsh','agy'].map(name=>[name,{jobs:{rows:new Map([
    [name,{status:'running'}],['old',{status:'answered'}]])}}]));
  await put('activity.json',[{jobId:'codex',status:'running',expiresAt:1001000},{jobId:'shared',status:'running',expiresAt:1001000},
    {jobId:'done',status:'answered',expiresAt:1001000},{jobId:'old',status:'running',expiresAt:999999}]);
  await put('activity/live.json',{id:'live',status:'running',updatedAt:999999,ttlMs:50});
  await put('activity/stale.json',{id:'stale',status:'running',updatedAt:1,ttlMs:50});
  for(const status of ['submitted','running','needsInput','unknownSubmission','answered'])await put(`tasks/${status}.json`,{id:status,status});
  await put('tasks/index.json',{children:{},pending:{id:'pending',status:'submitted'}});
  await put('workflow-runs/index.json',[...Array(25).fill({status:'succeeded'}),{status:'blocked'},{status:'running'}]);
  const before=await snapshot();
  assert.deepEqual(await read(adapters),{state:'active',activeCount:12,jobCount:10,workflowCount:2,uncertainCount:1,failedSources:[],checkedAt:1000000});
  assert.deepEqual(await snapshot(),before);
});

test('uncertain submissions and corrupt sources never imply clear; verified work wins',async t=>{
  const {read,put,snapshot}=await fixture(t);
  await put('tasks/maybe.json',{id:'maybe',status:'unknownSubmission'});
  assert.equal((await read()).state,'unknown');
  for(const path of ['tasks/bad.json','activity.json','workflow-runs/index.json'])await put(path,'{');
  const before=await snapshot(),result=await read();
  assert.equal(result.state,'unknown');
  assert.equal(result.uncertainCount,1);
  assert.equal(result.failedSources.length,3);
  assert.deepEqual(await snapshot(),before);
  await put('tasks/live.json',{id:'live',status:'needsInput'});
  assert.equal((await read()).state,'active');
});

for(const file of ['activity.json','activity/broken.json','tasks/index.json','tasks/broken.json','workflow-runs/index.json'])
  test('fails closed on damaged '+file,async t=>{
    const {read,put}=await fixture(t);
    await put(file,'{');
    const result=await read();
    assert.equal(result.state,'unknown');
    assert.equal(result.failedSources.length,1);
  });
