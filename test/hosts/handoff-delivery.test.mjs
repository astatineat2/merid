import test from 'node:test';
import {configDirEnv} from '../../adapters/adapter-contract.mjs';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdtemp,mkdir,writeFile,readFile,readdir,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {createMcpRuntime,TOOLS} from '../../hosts/mcp-server.mjs';
import {createPipeline} from '../../scripts/pipeline.mjs';
import {installCommitMsgHook} from '../../core/git-guard.mjs';
import {RunLedger} from '../../core/run-ledger.mjs';
import {worktreeGit} from '../../core/worktree.mjs';
import {registerDelivery,controlDelivery,deliveryAction} from '../../hosts/handoff-delivery.mjs';
import {withLock} from '../../core/task-store.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {startWorkflowRun,finishWorkflowRun} from '../../core/workflow-run.mjs';

const hash=s=>createHash('sha256').update(s).digest('hex');
const cli=fileURLToPath(new URL('../../scripts/handoff.mjs',import.meta.url));
async function fixture(t,{skip=false,workflow=false}={}){
  const root=await realpath(await mkdtemp(join(tmpdir(),'warp-handoff-')));
  t.after(()=>rm(root,{force:true,recursive:true,maxRetries:10}));
  const repo=join(root,'repo'),home=join(root,'state'),configDir=join(root,'config'),goalRoot=join(root,'goal');
  for(const dir of [repo,home,configDir,goalRoot])await mkdir(dir);
  const git=(...args)=>worktreeGit(repo,args);
  await git('init','-b','main');
  for(const [name,value] of Object.entries({'user.name':'test','user.email':'bot@example.com','commit.gpgsign':'false','core.hooksPath':join(repo,'.git','hooks')}))
    await git('config',name,value);
  await writeFile(join(repo,'file.txt'),'original');await git('add','.');await git('commit','-m','base');
  const config={stateHome:home,telemetryHome:home,projectBindings:[{repoPath:repo,...(!skip?{testCommand:[process.execPath,'-e','console.log("private test log")']}:{})}]};
  await writeFile(join(configDir,'config.json'),JSON.stringify(config));
  await writeFile(join(configDir,'pipeline.json'),JSON.stringify({workflow:{delivery:{review:{trigger:'always'}}}}));
  await installCommitMsgHook(repo,configDir);
  const task=join(root,'task.txt');await writeFile(task,'private prompt');
  let count=0;
  const adapters={codex:{run:async(_,a)=>{count++;await writeFile(join(a.worktree.path,'file.txt'),'modified');
    return {status:'answered',threadId:'private-thread',answer:'private response'}}},
    dsh:{run:async()=>({status:'answered',answer:JSON.stringify({passed:true,findings:[]})})}};
  const session='goal-session',pipe=await createPipeline({configDir,adapters});
  const wf=workflow?await startWorkflowRun(home,{conversationId:session,repoPath:repo,goal:'flow'}):null;
  const queued=await pipe.start({repo,branch:'feature',task,reviewer:'dsh:fixture',trustTests:!skip,...(wf?{runId:wf.runId,node:'verify'}:{})});
  const s=await pipe.run(queued.id);assert.equal(s.status,'succeeded',s.reason);
  const context={repoPath:repo,worktreePath:s.path,runId:s.id,conversationId:session,goalRoot};
  const spec={...context,goalRevision:4,ttlMs:600000,requirements:[hash('req')],constraints:[hash('limit')],decisions:[hash('choice')]};
  const runtime=async()=>{const rt=await createMcpRuntime({config,configDir,adapters});return (action,fields={})=>rt.callTool('agent_orchestrate',{action,...context,...fields})};
  return {home,repo,s,configDir,context,spec,runtime,wf,call:await runtime(),calls:()=>count};
}

test('4.1 exposes only export and receipt through MCP, without changing the legacy board',async()=>{
  const schema=TOOLS.find(x=>x.name==='agent_orchestrate').inputSchema.properties;
  for(const key of ['handoff_export','handoff_receive','handoff_publish'])assert.ok(schema.action.enum.includes(key));
  assert.ok(!schema.action.enum.includes('handoff_bind'));
  for(const key of ['packet','goalRoot','worktreePath','bindingId'])assert.ok(schema[key]);
});

test('revocation waits past five seconds and persists before reporting success',async t=>{
  const home=await mkdtemp(join(tmpdir(),'warp-revoke-'));
  t.after(()=>rm(home,{force:true,recursive:true,maxRetries:10}));
  const file=join(home,'handoff-protocol','bindings','pending.json');
  let pending;
  await withLock(file+'.lock',async()=>{
    await writeFile(file,JSON.stringify({authorized:true,packet:{runId:'pending'}}));
    pending=controlDelivery(home,'pending','revoke').then(result=>result,e=>e);
    await delay(5600);
  });
  const result=await pending;
  assert.equal(result.authorized,false);
  assert.equal(JSON.parse(await readFile(file,'utf8')).authorized,false);
  await assert.rejects(deliveryAction(home,{action:'handoff_receive',runId:'pending',packet:{}}),/已撤权/);
});

test('revocation CLI timeout reports failure without leaking lock details or applying later',
  {timeout:40000},async t=>{
  const home=await mkdtemp(join(tmpdir(),'warp-control-'));
  t.after(()=>rm(home,{force:true,recursive:true,maxRetries:10}));
  const file=join(home,'handoff-protocol','bindings','pending.json');
  await writeFile(join(home,'config.json'),JSON.stringify({stateHome:home}));
  const revoke=()=>promisify(execFile)(process.execPath,[cli,'revoke','pending'],{
    env:configDirEnv(home),windowsHide:true});
  await withLock(file+'.lock',async()=>{
    await writeFile(file,JSON.stringify({authorized:true,packet:{runId:'pending'}}));
    await assert.rejects(revoke(),e=>e.code===1&&e.stdout===''&&
      e.stderr.trim()==='交接记录正忙，本次撤权未生效，原授权可能仍有效，请稍后重试并核对结果');
  });
  assert.equal(JSON.parse(await readFile(file,'utf8')).authorized,true);
  assert.equal(JSON.parse((await revoke()).stdout).authorized,false);
  assert.equal(JSON.parse(await readFile(file,'utf8')).authorized,false);
});

test('receipt waits past the default lock window and rechecks revocation after acquisition',async t=>{
  const home=await mkdtemp(join(tmpdir(),'warp-revoke-'));
  t.after(()=>rm(home,{force:true,recursive:true,maxRetries:10}));
  const file=join(home,'handoff-protocol','bindings','pending.json');
  const args={action:'handoff_receive',runId:'pending',bindingId:'test',packet:{}};
  let checked;
  await withLock(file+'.lock',async()=>{
    await writeFile(file,JSON.stringify({authorized:true,packet:{runId:'pending',bindingId:'test'}}));
    checked=deliveryAction(home,args).then(()=>null,e=>e);
    await delay(5600);
    await writeFile(file,JSON.stringify({authorized:false}));
  });
  assert.match((await checked).message,/已撤权/);
  assert.deepEqual(await readdir(join(home,'handoff-protocol')),['bindings']);
});

test('receipt lock timeout is bounded, distinct from bad evidence and discloses no owner details',{timeout:30000},async t=>{
  const home=await mkdtemp(join(tmpdir(),'warp-busy-'));
  t.after(()=>rm(home,{force:true,recursive:true,maxRetries:10}));
  const file=join(home,'handoff-protocol','bindings','pending.json');
  const args={action:'handoff_receive',runId:'pending',bindingId:'test',packet:{}};
  await withLock(file+'.lock',async()=>{
    await assert.rejects(deliveryAction(home,args),{code:'HANDOFF_BUSY',message:'交接记录正忙，等待超时，请稍后用原交接包重试'});
    assert.equal((await readdir(file+'.lock')).length,1);
  });
  await assert.rejects(deliveryAction(home,args),/已撤权/);
  await writeFile(file,JSON.stringify({authorized:true,revision:1,stopped:false,
    packet:{runId:'pending',bindingId:'test',goalRevision:1}}));
  await withLock(join(home,'pipeline-runs','pending.json.lock'),async()=>{
    await assert.rejects(deliveryAction(home,args),{code:'HANDOFF_SOURCE_BUSY',message:'交接来源正忙，等待超时，请稍后用原交接包重试'});
  });
  assert.deepEqual(await readdir(join(home,'handoff-protocol')),['bindings']);
});

test('4.1 CLI binds real delivery, exports opaque references, receives once across retries and revokes',async t=>{
  const {s,spec,home,call,configDir,runtime,calls,context}=await fixture(t);
  await assert.rejects(call('handoff_export'));
  const file=join(configDir,'example.json');await writeFile(file,JSON.stringify(spec));
  const {stdout}=await promisify(execFile)(process.execPath,[cli,'bind',file],{env:configDirEnv(configDir),windowsHide:true});
  const registration=JSON.parse(stdout);
  assert.ok(registration.bindingId);
  await assert.rejects(call('handoff_export'));
  context.bindingId=registration.bindingId;
  await assert.rejects(registerDelivery(home,{...spec,conversationId:'other'}));
  const {packet}=await call('handoff_export');
  assert.equal(packet.bindingId,registration.bindingId);
  assert.equal(packet.requestId,s.dispatch.ref.requestId);
  assert.equal(packet.commit,s.commits[0]);assert.equal(packet.treeHash,s.tree);
  assert.equal(packet.goalRevision,4);assert.deepEqual(packet.decisions,spec.decisions);
  assert.equal(packet.checks.length,2);
  assert.doesNotMatch(JSON.stringify(packet),/private|goal-session|warp-handoff-|file.txt/);
  for(const fields of [{bindingId:'other'},{conversationId:'wrong'},{goalRoot:s.repo},{repoPath:s.path},{worktreePath:s.repo},{worktreePath:null}])
    await assert.rejects(call('handoff_export',fields));
  await assert.rejects(call('handoff_receive',{packet:{...packet,goalRevision:5}}));
  const peer=await runtime();
  const received=await Promise.all([call('handoff_receive',{packet}),peer('handoff_receive',{packet})]);
  assert.deepEqual(received.map(r=>r.decision).sort(),['receipt_only','suggest_review']);
  const replay=await (await runtime())('handoff_receive',{packet});
  assert.equal(replay.decision,'receipt_only');assert.equal(calls(),1);
  assert.deepEqual((await call('handoff_list')).cards,[]);
  await controlDelivery(home,s.id,'revoke');
  await assert.rejects(call('handoff_receive',{packet}));
  await assert.rejects(call('handoff_export'));
});

test('4.1 skipped project tests never suggest acceptance, required checks cannot be reduced',async t=>{
  const {spec,home,call,context}=await fixture(t,{skip:true});
  await assert.rejects(registerDelivery(home,{...spec,required:['review']}));
  context.bindingId=(await registerDelivery(home,spec)).bindingId;
  const {packet}=await call('handoff_export');
  assert.equal(packet.checks.find(c=>c.id==='test').outcome,'not_run');
  assert.equal((await call('handoff_receive',{packet})).decision,'insufficient');
});

test('4.1 recheck source on receipt, refuse changed proof and archive a late result after goal revision changes',async t=>{
  const {spec,home,call,s,context}=await fixture(t);
  context.bindingId=(await registerDelivery(home,spec)).bindingId;
  const {packet}=await call('handoff_export');
  const file=join(home,'pipeline-runs',s.id+'.json');
  const original=await readFile(file);
  for(const change of [{test:{...s.test,treeHash:'a'.repeat(40)}},{review:{...s.review,passed:false}},{threadId:'other'},{supersededBy:'next'}]){
    await writeFile(file,JSON.stringify({...s,...change}));
    await assert.rejects(call('handoff_receive',{packet}));
  }
  await writeFile(file,original);
  const journal=join(home,'dispatch-journal',hash(s.dispatch.ref.requestId)+'.json');
  const snapshot=await readFile(journal);
  const row=JSON.parse(snapshot);
  await writeFile(journal,JSON.stringify({...row,generation:row.generation+1}));
  await assert.rejects(call('handoff_receive',{packet}));
  await writeFile(journal,snapshot);
  await worktreeGit(s.path,['update-ref','HEAD',s.worktree.base]);
  await assert.rejects(call('handoff_receive',{packet}));
  await worktreeGit(s.path,['update-ref','HEAD',packet.commit]);
  await controlDelivery(home,s.id,'advance',5);
  await assert.rejects(controlDelivery(home,s.id,'advance',4));
  assert.equal((await call('handoff_receive',{packet})).decision,'stale_archive');
  await new RunLedger(home).append('guard',{...s.review,passed:false});
  await assert.rejects(call('handoff_receive',{packet}));
});

test('4.1 a cancelled parent workflow takes priority over its successful pipeline',async t=>{
  const {spec,home,call,wf,context}=await fixture(t,{workflow:true});
  context.bindingId=(await registerDelivery(home,spec)).bindingId;
  const {packet}=await call('handoff_export');
  await finishWorkflowRun(home,{runId:wf.runId,conversationId:spec.conversationId,status:'cancelled'});
  assert.equal((await call('handoff_receive',{packet})).decision,'stopped_archive');
});

test('4.1 explicit stop takes precedence over a changed revision, no target data written',async t=>{
  const {spec,home,call,context}=await fixture(t);
  const sentinel=join(spec.goalRoot,'target.json');
  await writeFile(sentinel,'untouched');
  context.bindingId=(await registerDelivery(home,spec)).bindingId;
  const {packet}=await call('handoff_export');
  await controlDelivery(home,spec.runId,'advance',5);
  await controlDelivery(home,spec.runId,'stop');
  const info=await call('handoff_export');
  assert.equal(info.stopped,true);assert.equal(info.stale,true);
  assert.equal((await call('handoff_receive',{packet})).decision,'stopped_archive');
  assert.equal(await readFile(sentinel,'utf8'),'untouched');
  assert.deepEqual(await readdir(spec.goalRoot),['target.json']);
});
