import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,mkdir,readFile,writeFile,stat,rm,utimes,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {writeFileSync} from 'node:fs';
import {join,basename} from 'node:path';
import {writeActivity,heartbeatActivity,clearActivity,listActivities} from '../../core/activity-board.mjs';
import {DEFAULT_HARD_LIMITS,evaluateHardLimits,cleanupZombies} from '../../core/zombie-cleanup.mjs';
import {discoverCodexProjects,resolveCodexProjectRoot} from '../../core/codex-projects.mjs';
import {AppServerAdapter} from '../../adapters/codex-app-server/index.mjs';
import {createConsoleHandler} from '../../hosts/app-console.mjs';
import {consoleOperations} from '../../hosts/console-operations.mjs';
import {withLock} from '../../core/task-store.mjs';
async function temp(t){const p=await mkdtemp(join(tmpdir(),'b7-'));t.after(()=>rm(p,{recursive:true,force:true,maxRetries:10,retryDelay:50}));return p;}
const missing=p=>assert.rejects(stat(p),{code:'ENOENT'});

test('activity: atomic rows, heartbeat, master-first order, redaction, stale pruning',async t=>{
  const home=await temp(t),now=Date.now(),alive=p=>p===11;
  assert.deepEqual(await listActivities(home),[]);
  for(const [id,kind,pid,age] of [['old','worker',11,8],['new','worker',11,4],['boss','master',11,10],['dead','worker',12,3],['expired','worker',11,11]]){
    await writeActivity(home,{id,agent:'host',kind,pid,startedAt:now-age,updatedAt:now-age,ttlMs:10,title:'sk-private '+ 'x'.repeat(100)});
  }
  const file=id=>join(home,'activity',id+'.json');
  await writeFile(file('corrupt'),'{');
  const rows=await listActivities(home,{now,alive,pruneExpired:false});
  assert.deepEqual(rows.map(r=>r.id),['boss','new','old']);
  assert.equal(rows[0].title.length,64);assert.match(rows[0].title,/REDACTED/);assert.doesNotMatch(await readFile(file('boss'),'utf8'),/sk-private/);
  await stat(file('dead'));await stat(file('expired'));await listActivities(home,{now,alive});await missing(file('dead'));await missing(file('expired'));
  await heartbeatActivity(home,'old',{status:'blocked'});const row=JSON.parse(await readFile(file('old')));
  assert.equal(row.startedAt,now-8);assert.ok(row.updatedAt>=now);assert.equal(row.status,'blocked');assert.equal(row.pid,11);
  await writeActivity(home,{id:'long-master',agent:'host',kind:'master',pid:11,startedAt:now-300000,updatedAt:now-300000,ttlMs:1800000,title:'long step'});
  assert.ok((await listActivities(home,{now,alive})).some(r=>r.id==='long-master'));
  assert.ok(!(await listActivities(home,{now:now+1600000,alive})).some(r=>r.id==='long-master'));
  await clearActivity(home,'old');await clearActivity(home,'old');await missing(file('old'));
  await assert.rejects(writeActivity(home,{id:'../outside'}));
});

test('cleanup never deletes unrecognized or empty lock directories or files',async t=>{
  const home=await temp(t),now=Date.now(),old=new Date(now-240000),p=(...s)=>join(home,...s);
  await mkdir(p('user-data.lock'));await writeFile(p('user-data.lock','important.txt'),'keep');
  await mkdir(p('empty-mutex.lock'));
  await writeFile(p('notes.lock'),'not a pid');
  await utimes(p('user-data.lock','important.txt'),old,old);await utimes(p('user-data.lock'),old,old);await utimes(p('empty-mutex.lock'),old,old);await utimes(p('notes.lock'),old,old);
  const res=await cleanupZombies(home,{now,alive:()=>false,dryRun:false});
  assert.deepEqual(res.removedLocks,[]);
  assert.equal(await readFile(p('user-data.lock','important.txt'),'utf8'),'keep');
  await stat(p('empty-mutex.lock'));
  assert.equal(await readFile(p('notes.lock'),'utf8'),'not a pid');
});

test('cleanup preserves fresh/live/hidden/deep locks; dry-run previews the same bounded changes as apply',async t=>{
  const home=await temp(t),now=Date.now(),old=new Date(now-240000),alive=p=>p===process.pid;
  const p=(...s)=>join(home,...s),touch=async name=>utimes(p(name),old,old);
  for(const dir of ['sub','sub/deep','.hidden','node_modules','sub/gone.lock','both.lock'])await mkdir(p(dir));
  for(const [name,text] of [['gone.lock','123'],['live.lock',JSON.stringify({pid:process.pid})],['fresh.lock','123'],['sub/gone.lock/owner.json','{"pid":123}'],['both.lock/pid',String(process.pid)],['both.lock/owner.json','123'],['sub/deep/skip.lock','123'],['.hidden/skip.lock','123'],['node_modules/skip.lock','123']]){
    await writeFile(p(name),text);if(name!=='fresh.lock')await touch(name);
  }
  await touch('sub/gone.lock');await touch('both.lock');
  const liveWorker={pid:process.pid,agent:'codex',owner:process.pid};
  // 123: dead worker; reused: a live PID whose registering MCP owner is gone (Windows PID reuse); legacy: no owner.
  await writeFile(p('active-workers.json'),JSON.stringify({workers:[{pid:123,owner:process.pid},{pid:process.pid,owner:123},{pid:process.pid},liveWorker]}));
  await writeActivity(home,{id:'expired',updatedAt:now-120001,pid:process.pid});await writeActivity(home,{id:'dead',pid:123});
  await withLock(p('sub','owned.lock'),async()=>{
    await touch('sub/owned.lock');
    for(const dryRun of [true,false]){
      const result=await cleanupZombies(home,{now,alive,dryRun});
      assert.deepEqual(result.removedLocks.sort(),['gone.lock',join('sub','gone.lock')].sort());assert.deepEqual(result.prunedWorkers,[123,process.pid,process.pid]);
      assert.deepEqual(result.prunedActivities.sort(),['dead','expired']);assert.equal(result.checkedAt,now);assert.equal(result.dryRun,dryRun);
      if(dryRun){await stat(p('gone.lock'));await stat(p('sub/gone.lock'));await stat(p('activity/expired.json'));assert.equal(JSON.parse(await readFile(p('active-workers.json'))).workers.length,4);}
    }
    await stat(p('sub/owned.lock'));
  });
  for(const name of ['fresh.lock','live.lock','both.lock/pid','sub/deep/skip.lock','.hidden/skip.lock','node_modules/skip.lock'])await stat(p(name));
  for(const name of ['gone.lock','sub/gone.lock','activity/dead.json','activity/expired.json'])await missing(p(name));
  assert.deepEqual(JSON.parse(await readFile(p('active-workers.json'))).workers,[liveWorker]);
});

test('cleanup rechecks a lock that changed owner during the PID probe',async t=>{
  const home=await temp(t),p=join(home,'changing.lock');await writeFile(p,'123');await utimes(p,0,0);
  const live=JSON.stringify({pid:String(process.pid)});
  const alive=pid=>{if(pid===123){writeFileSync(p,live);return false;}return pid===process.pid;};
  assert.deepEqual((await cleanupZombies(home,{alive})).removedLocks,[]);
  await utimes(p,0,0);assert.deepEqual((await cleanupZombies(home,{alive})).removedLocks,[]);
  assert.equal(await readFile(p,'utf8'),live);
});

test('hard limits use strict finite comparisons',()=>{
  assert.ok(Object.isFrozen(DEFAULT_HARD_LIMITS));
  for(const [metric,limit,max] of [['rounds','maxRounds',6],['durationSec','maxDurationSec',1800],['toolCalls','maxToolCalls',200]]){
    for(const v of [undefined,Infinity,NaN,'9999',max])assert.equal(evaluateHardLimits({[metric]:v}).exceeded,false);
    const r=evaluateHardLimits({[metric]:max+1});assert.equal(r.exceeded,true);assert.equal(r.current,max+1);assert.equal(r.max,max);assert.equal(r.limitName,limit);assert.ok(r.reason);
    assert.equal(evaluateHardLimits({[metric]:9999},{[limit]:Infinity}).exceeded,false);
  }
});

test('desktop discovery is read-only, deduplicated, capped, and tolerates missing/corrupt state',async t=>{
  const home=await temp(t),dir=join(home,'.codex'),sourcePath=join(dir,'.codex-global-state.json'),absent={available:false,sourcePath,projects:[]};
  assert.deepEqual(await discoverCodexProjects({home}),absent);await mkdir(dir);await writeFile(sourcePath,'{');assert.deepEqual(await discoverCodexProjects({statePath:sourcePath}),absent);
  const absentDir=join(home,'sk-private'),content=JSON.stringify({'electron-saved-workspace-roots':[home,null,{}],'active-workspace-roots':[{path:home},{path:absentDir}],workspaceRoots:[dir],projects:Array.from({length:60},(_,i)=>join(home,String(i)))});
  await writeFile(sourcePath,content);const before=await stat(sourcePath,{bigint:true});const result=await discoverCodexProjects({home});
  assert.equal(result.available,true);assert.equal(result.projects.length,50);assert.deepEqual(result.projects[0],{path:home,label:basename(home),exists:true});assert.equal(result.projects[1].exists,false);assert.equal(result.projects[2].path,dir);assert.doesNotMatch(JSON.stringify(result),/sk-private/);
  assert.equal((await stat(sourcePath,{bigint:true})).mtimeNs,before.mtimeNs);assert.equal(await readFile(sourcePath,'utf8'),content);
  const config={codexChannelA:{desktopProjectRoot:dir}};assert.equal(await resolveCodexProjectRoot({config}),dir);assert.equal(await resolveCodexProjectRoot({config,projectPath:home}),home);
  for(const projectPath of ['relative',sourcePath,absentDir])assert.equal(await resolveCodexProjectRoot({config,projectPath}),null);
});

test('Codex ask/review use an ephemeral desktop workspace; coding stays persistent in its worktree',async t=>{
  const home=await temp(t),wt=join(home,'proj','wt');await mkdir(wt,{recursive:true});await writeFile(join(wt,'.git'),'gitdir: fixture');
  for(const [mode,override,expected] of [['ask',undefined,true],['review',undefined,true],['coding',undefined,false],['ask',false,false]]){
    let start;const rpc=Object.assign(new EventEmitter(),{async call(method,params){if(method==='thread/start'){start=params;return {thread:{id:'th'}};}if(method==='turn/start')return {turn:{id:'tu'}};return {};}});
    const app=new AppServerAdapter({connect:()=>rpc,config:{stateHome:home,codexChannelA:{desktopProjectRoot:home,worktreeDir:home}}});
    await app.run('scope',{mode,prompt:'test',syncWaitSec:0,ephemeral:override,...(mode==='coding'?{project:'proj',worktree:{path:wt,repo:home}}:{})});
    assert.equal(start.ephemeral,expected);assert.equal(start.cwd,await realpath(mode==='coding'?wt:home));
  }
});

test('both console dispatchers merge and bound live jobs, discover projects and validate cleanup',async t=>{
  const home=await temp(t),row={jobId:'job',scope:'scope',status:'running',title:'local'},jobs={rows:new Map([['job',row]])};
  const rt={home,adapters:{agy:{jobs},codex:{jobs}},config:{telemetryHome:home}};
  await writeActivity(home,{id:'job',agent:'codex'});await writeActivity(home,{id:'master',kind:'master',agent:'host',canCancel:true});
  const handle=createConsoleHandler(rt),ops=consoleOperations(rt);
  for(const call of [(action,params={})=>handle('app_console_action',{action,...params}),(action,params={})=>ops.get(action)(params)]){
    const poll=await call('active_jobs_poll');assert.ok(Number.isFinite(poll.checkedAt));assert.equal(poll.jobs.length,3);assert.deepEqual(poll.jobs.map(r=>r.agent).sort(),['codex','gemini','host']);
    assert.equal(poll.jobs[0].jobId,'master');assert.equal(poll.jobs[0].canCancel,false);assert.equal(poll.jobs[0].cancelHint,'请在宿主对话界面停止');
    assert.equal((await call('codex_projects')).available,false);assert.equal((await call('zombie_cleanup',{dryRun:true})).dryRun,true);
    await assert.rejects(async()=>call('zombie_cleanup',{dryRun:'false'}));
  }
});
