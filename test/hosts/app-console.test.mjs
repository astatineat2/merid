import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,utimes,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {consoleTools,pollActiveJobs} from '../../hosts/app-console.mjs';
import {projectKey} from '../../core/project-settings.mjs';
import {writeActivity} from '../../core/activity-board.mjs';
import {operationHttpMethod,MUTATING_OPERATIONS} from '../../hosts/console-routes.mjs';

test('项目看板保留并标记无归属任务，不显示其他项目的任务',async t=>{
  const home=await mkdtemp(join(tmpdir(),'warp-project-jobs-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const repoPath=join(home,'repo'),other=join(home,'other');
  for(const [jobId,path] of [['mine',repoPath],['theirs',other]]){
    await writeActivity(home,{id:jobId,jobId,kind:'worker',agent:'codex',status:'running',projectKey:await projectKey(path)});
  }
  const adapters={codex:{jobs:{rows:new Map([['memory',{jobId:'memory',status:'running'}]])}},
    desktop:{store:{activeTasks:async()=>[{id:'desktop',status:'running'}]}}};
  const {jobs}=await pollActiveJobs({adapters,home},{repoPath});
  assert.deepEqual(jobs.map(j=>j.jobId).sort(),['desktop','memory','mine']);
  for(const id of ['desktop','memory'])assert.equal(jobs.find(j=>j.jobId===id).projectKnown,false);
  assert.notEqual(jobs.find(j=>j.jobId==='mine').projectKnown,false);
});

test('activity operations have the correct schema and HTTP mutation boundaries',()=>{
  const schema=consoleTools.find(t=>t.name==='app_console_action').inputSchema;
  for(const [op,method] of [['codex_projects','GET'],['active_jobs_poll','GET'],['zombie_cleanup','POST']]){
    assert.ok(schema.properties.action.enum.includes(op));assert.equal(operationHttpMethod(op),method);
    assert.equal(MUTATING_OPERATIONS.has(op),method==='POST');
  }
  assert.deepEqual(schema.properties.dryRun,{type:'boolean'});
});

test('startup reaps stale lock and workflow start/step/finish publish the master to another runtime',async t=>{
  const home=await mkdtemp(join(tmpdir(),'activity-runtime-'));t.after(()=>rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const lock=join(home,'abandoned.lock');await writeFile(lock,'{"pid":999999999}');await utimes(lock,0,0);
  const options={config:{stateHome:home,telemetryHome:home},configDir:home};
  const rt=await createMcpRuntime(options),other=await createMcpRuntime(options);
  const workflow=(runAction,args)=>rt.callTool('agent_orchestrate',{action:'workflow_run',conversationId:'activity-test',runAction,...args});
  const poll=async()=>(await other.callTool('app_console_action',{action:'active_jobs_poll'})).jobs;
  const {run}=await workflow('start',{goal:'check sk-private'}),runId=run.runId;
  const [master]=await poll();assert.equal(master.jobId,'master-'+runId);assert.equal(master.kind,'master');assert.equal(master.agent,'host');assert.equal(master.canCancel,false);assert.equal(master.title,'check [REDACTED]');
  await workflow('step',{runId,nodeId:'intake',stepStatus:'blocked'});assert.equal((await poll())[0].status,'blocked');
  await workflow('finish',{runId,status:'cancelled'});assert.deepEqual(await poll(),[]);await assert.rejects(stat(lock),{code:'ENOENT'});
  let release,onEnter;const gate=new Promise(r=>{release=r;}),entered=new Promise(r=>{onEnter=r;});
  const rtW=await createMcpRuntime({...options,adapters:{claude:{run:async()=>{onEnter();await gate;return {jobId:'c-1',status:'answered',answer:'ok'};}}}});
  const pending=rtW.callTool('agent_orchestrate',{action:'dispatch_agent',agent:'claude',slot:'propose',prompt:'cross-proc worker'});
  await entered;
  assert.ok((await poll()).some(j=>j.agent==='claude'&&j.kind==='worker'));
  release();await pending;
  assert.equal((await poll()).some(j=>j.agent==='claude'),false);
});
