import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,stat,utimes,writeFile} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {captureRuntimeSnapshot,checkRuntimeDrift} from '../../core/runtime-version.mjs';
import {operationHttpMethod,MUTATING_OPERATIONS} from '../../hosts/console-routes.mjs';
import {consoleTools} from '../../hosts/app-console.mjs';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';

async function tempDir(t){
  const dir=await mkdtemp(join(tmpdir(),'live-drift-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  return dir;
}

test('runtime drift compares watched mtimes even outside Git',async t=>{
  const repoRoot=await tempDir(t), files=['worker.js','late.js','missing.js'];
  const path=join(repoRoot,files[0]);
  await writeFile(path,'v1');
  const snapshot=await captureRuntimeSnapshot({repoRoot,files});
  assert.equal(snapshot.head,null);
  assert.deepEqual(snapshot.mtimes,{'worker.js':(await stat(path)).mtimeMs});
  assert.equal(snapshot.maxMtimeMs,snapshot.mtimes['worker.js']);
  assert.equal(snapshot.pid,process.pid);
  const check=()=>checkRuntimeDrift(snapshot,{files});
  const initial=await check();
  assert.equal(initial.drifted,false);assert.equal(initial.message,null);
  await utimes(path,100,100);await writeFile(join(repoRoot,files[1]),'new');
  const current=await check();
  assert.equal(current.drifted,true);assert.equal(current.headChanged,false);
  assert.equal(current.currentHead,null);assert.equal(current.startedAt,snapshot.startedAt);
  assert.deepEqual(current.changedFiles,files.slice(0,2));assert.match(current.message,/重载 codex-dual-bridge/);
});

test('changing Git HEAD alone flags the original runtime',async t=>{
  const repoRoot=await tempDir(t);
  const git=(...args)=>promisify(execFile)('git',['-C',repoRoot,...args],{windowsHide:true});
  await git('init','-q');
  const commit=()=>git('-c','user.name=test','-c','user.email=test@example.invalid','commit',
    '--no-gpg-sign','--allow-empty','-qm','snapshot');
  await commit();
  const snapshot=await captureRuntimeSnapshot({repoRoot,files:[]});
  assert.ok(snapshot.head);await commit();
  const drift=await checkRuntimeDrift(snapshot,{files:[]});
  assert.equal(drift.drifted,true);assert.equal(drift.headChanged,true);
  assert.equal(drift.startedHead,snapshot.head);assert.notEqual(drift.currentHead,snapshot.head);
  assert.deepEqual(drift.changedFiles,[]);
});

test('runtime version status is read-only and available in MCP snapshots and actions',async t=>{
  const action='runtime_version_status',home=await tempDir(t);
  assert.equal(operationHttpMethod(action),'GET');assert.ok(!MUTATING_OPERATIONS.has(action));
  assert.ok(consoleTools.find(tool=>tool.name==='app_console_action').inputSchema.properties.action.enum.includes(action));
  const rt=await createMcpRuntime({config:{stateHome:home,telemetryHome:home},configDir:home});
  const direct=await rt.callTool('app_console_action',{action});
  const state=await rt.callTool('app_console_state',{});
  assert.ok(state.capabilities.includes(action));assert.equal(direct.drifted,false);
  assert.deepEqual(state.runtimeDrift,{...direct,checkedAt:state.runtimeDrift.checkedAt});
  await assert.rejects(rt.callTool('app_console_action',{action,dryRun:true}));
  rt.getRuntimeDrift=async()=>{throw Error('cannot stat file')};
  assert.deepEqual((await rt.callTool('app_console_state',{})).runtimeDrift,{drifted:false,changedFiles:[]});
});

test('两个工作台入口都提供实时任务和版本漂移提示，不注入 HTML',async()=>{
  const src=name=>readFile(new URL('../../hosts/mcp-app/src/'+name,import.meta.url),'utf8');
  const [template,app,web]=await Promise.all(['template.html','app.js','entry-web.js'].map(src));
  for(const source of [template,app]){
    assert.doesNotMatch(source,/innerHTML/);
    for(const marker of ['driftBanner','is-master','cleanZombiesBtn'])assert.ok(source.includes(marker),marker);
  }
  for(const op of ['active_jobs_poll','runtime_version_status','zombie_cleanup'])assert.ok(app.includes(op),op);
  assert.match(web,/queued\('active_jobs_poll',projectArgs\('active_jobs_poll',\{\},args\.repoPath\)\)/);assert.doesNotMatch(web,/activeJobs:\s*\[\]/);
});
