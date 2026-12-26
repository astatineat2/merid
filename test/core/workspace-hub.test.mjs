import test from 'node:test';
import assert from 'node:assert/strict';
import {access,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {homedir,tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {defaultWorkspaceRoot,resolveWorkspaceLayout,repoSlug} from '../../core/workspace-layout.mjs';
import {acquireSlot,listSlots,releaseSlot,retireSlot} from '../../core/slot-pool.mjs';
import {safeWriteTaskArchive,writeTaskArchive} from '../../core/archive-writer.mjs';
import {createWorktree,registered,handoffToDesktop,cleanupWorktree} from '../../core/worktree.mjs';
import {AppServerAdapter} from '../../adapters/codex-app-server/index.mjs';
import {DshAdapter} from '../../adapters/dsh-headless.mjs';
import {ClaudeAdapter} from '../../adapters/claude-cli.mjs';
import {AgyAdapter} from '../../adapters/agy-cli.mjs';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {doctor} from '../../scripts/doctor.mjs';
import {parseCleanupArgs,runCleanup} from '../../scripts/cleanup.mjs';

const exec=promisify(execFile),git=async(dir,...args)=>(await exec('git',['-C',dir,...args],{windowsHide:true})).stdout.trim();
async function fixture(t){
  const root=await realpath(await mkdtemp(join(tmpdir(),'batch-e-')));t.after(()=>rm(root,{recursive:true,force:true,maxRetries:4}));
  const repo=join(root,'Repo A'),home=join(root,'state'),config={stateHome:home};
  await mkdir(repo);await git(repo,'init','-q');await git(repo,'config','user.name','fixture');await git(repo,'config','user.email','test@example.invalid');
  await git(repo,'config','core.hooksPath','.no-hooks');await git(repo,'config','commit.gpgsign','false');
  await writeFile(join(repo,'.gitignore'),'*.ignored\n');await git(repo,'add','.');await git(repo,'commit','-qm','base');
  return {root,repo,home,config,layout:resolveWorkspaceLayout({repoPath:repo,config})};
}
const missing=path=>assert.rejects(access(path),{code:'ENOENT'});
const rows=async file=>(await readFile(file,'utf8')).trim().split('\n').map(JSON.parse);

test('layout precedence, safe components, read-only slot and workspace diagnostics',async t=>{
  const {repo,home,config,layout,root}=await fixture(t);
  assert.equal(defaultWorkspaceRoot(),join(homedir(),'.local','state','agent-orchestrator','warp'));
  assert.equal(defaultWorkspaceRoot(config),join(home,'warp'));assert.equal(defaultWorkspaceRoot({...config,workspaceRoot:root}),root);
  assert.equal(layout.slug,'repo-a');assert.equal(repoSlug('!!!'),'default');assert.equal(repoSlug('a'.repeat(60)).length,40);
  assert.equal(basename(layout.codexHub),'agy-hub');assert.equal(basename(layout.claudeDir),'agy-repo-a');assert.equal(basename(layout.dshDir),'agy-repo-a');
  assert.equal(layout.slotPath('codex','../../Project A',1),join(layout.codexSlotsDir,'agy-project-a-w1'));
  assert.throws(()=>layout.archiveDir('../elsewhere'));assert.deepEqual(await listSlots({repo,home}),[]);
  const report=await doctor({config:{...config,legacyRoot:join(root,'absent')},invoke:async()=>'git',locate:async()=>({available:false}),desktop:{health:async()=>({})}});
  assert.deepEqual(report.workspace,{workspaceRoot:join(home,'warp'),legacyWorktreesCount:0});await missing(home);
});

test('concurrent pool capacity, immutable retirement, stale owners and ignored files',async t=>{
  const f=await fixture(t),opts={...f,project:'one'};
  const settled=await Promise.allSettled([1,2,3,4].map(i=>acquireSlot({...opts,jobId:`job-${i}`})));
  const rented=settled.filter(x=>x.status==='fulfilled').map(x=>x.value).sort((a,b)=>a.slotIndex-b.slotIndex);
  assert.deepEqual(rented.map(x=>x.slotIndex),[1,2,3]);assert.match(settled.find(x=>x.status==='rejected').reason.message,/w1: busy.*w2: busy.*w3: busy/);
  const [one,two]=rented;
  await writeFile(join(one.worktree.path,'x.ignored'),'precious');await assert.rejects(releaseSlot({...opts,slotIndex:1,jobId:'wrong'}));
  await assert.rejects(releaseSlot({...opts,slotIndex:1}),/jobId required/);
  await releaseSlot({...opts,slotIndex:1,jobId:one.worktree.leaseId});await retireSlot({...opts,worktreePath:two.worktree.path,jobId:two.worktree.leaseId});
  await assert.rejects(acquireSlot(opts),/w1: dirty.*w2: retired.*w3: busy/);await assert.rejects(releaseSlot({...opts,slotIndex:2,jobId:two.worktree.leaseId}));
  assert.equal(await readFile(join(one.worktree.path,'x.ignored'),'utf8'),'precious');await assert.rejects(cleanupWorktree(one.worktree),/Pooled/);
});

test('reuse writes the divergent HEAD to a hidden ref before checkout and refreshes the marker',async t=>{
  const f=await fixture(t),opts={...f,project:'Alpha'};
  const first=await acquireSlot({...opts,jobId:'original'});assert.equal(first.reused,false);
  await git(first.worktree.path,'commit','--allow-empty','-qm','detached');const head=await git(first.worktree.path,'rev-parse','HEAD');
  await releaseSlot({...opts,slotIndex:1,jobId:'original'});
  const next=await acquireSlot({...opts,jobId:'next',branch:'builder-change'});
  assert.equal(next.reused,true);assert.equal(next.preservedRef,'refs/agy/alpha/original');assert.equal(await git(f.repo,'rev-parse',next.preservedRef),head);
  assert.equal(await git(next.worktree.path,'branch','--show-current'),'builder-change');assert.deepEqual((await registered(next.worktree)).record,next.worktree);
  await assert.rejects(releaseSlot({...opts,slotIndex:1,jobId:'original'}));await releaseSlot({...opts,slotIndex:1,jobId:'next'});
  const again=await acquireSlot(opts);assert.equal(again.preservedRef,null);assert.equal(await git(again.worktree.path,'branch','--show-current'),'');
  assert.notEqual(resolveWorkspaceLayout({repoPath:join(f.root,'dir1','same'),config:f.config}).base,resolveWorkspaceLayout({repoPath:join(f.root,'dir2','same'),config:f.config}).base);
});

test('archives omit bodies and errors unless explicitly enabled',async t=>{
  const f=await fixture(t),agent='codex';
  const path=await writeTaskArchive({repoPath:f.repo,config:f.config,agent,prompt:'private prompt',answer:'private answer',error:'private error'});
  assert.doesNotMatch(await readFile(path,'utf8'),/private|## (Prompt|Answer|Error)/);
  const [row]=await rows(join(f.layout.archiveDir(agent),'index.jsonl'));
  assert.deepEqual([row.promptChars,row.answerChars],[14,14]);
  assert.doesNotMatch(JSON.stringify(row),/private/);
});

test('archives redact text and metadata, bound prompts, index collisions, and safe resume commands',async t=>{
  const f=await fixture(t),opts={repoPath:f.repo,config:f.config,now:new Date('2025-01-02T03:04:05Z'),jobId:'job',title:'sk-hidden',prompt:'ghp_secret '+'x'.repeat(2200),answer:'Bearer abc',error:'sk-err',cwd:f.repo,status:'failed'};
  for(const [agent,cmd] of [['claude','claude --resume sid'],['codex','codex resume tid'],['dsh','dsh tui --resume sid']]){
    const path=await writeTaskArchive({...opts,config:{...f.config,archiveIncludeBody:true},agent,sessionId:'sid',threadId:'tid'});
    const text=await readFile(path,'utf8');assert.ok(text.includes(cmd));assert.doesNotMatch(text,/sk-hidden|ghp_secret|Bearer abc|sk-err/);assert.equal(text.split('## Prompt\n\n')[1].split('\n\n')[0].length,2000);
    assert.equal(basename(path),'2025-01-02_030405_job.md');const [row]=await rows(join(f.layout.archiveDir(agent),'index.jsonl'));assert.equal(row.title,'[REDACTED]');assert.equal(row.resume,cmd);
  }
  await Promise.all([1,2].map(()=>writeTaskArchive({...opts,agent:'claude',sessionId:'sid; bad'})));const history=await rows(join(f.layout.archiveDir('claude'),'index.jsonl'));
  assert.equal(new Set(history.map(x=>x.file)).size,3);assert.equal(history[1].resume,null);assert.equal(await safeWriteTaskArchive({...opts,agent:'???'}),null);
});

function appFixture(config,extra={}){
  let thread=0,turn=0;const calls=[];
  const rpc=Object.assign(new EventEmitter(),{async call(method,params){calls.push({method,params});
    if(method==='thread/start')return {thread:{id:'t'+ ++thread}};if(method==='turn/start')return {turn:{id:'u'+ ++turn}};return {};}});
  const app=new AppServerAdapter({config,connect:async()=>rpc,desktop:{call:async()=>{}},board:{publish:async()=>({})},...extra});
  const finish=async(j,status='completed',text='done')=>{
    const params={threadId:j.threadId,turnId:j.turnId};if(text)app.event({method:'item/completed',params:{...params,item:{type:'agentMessage',text}}});
    app.event({method:'turn/completed',params:{...params,turn:{id:j.turnId,status}}});return app.status('s',j.jobId,{waitSec:1});
  };
  const run=args=>app.run('s',{prompt:'go',syncWaitSec:0,...args});return {rpc,app,calls,finish,run};
}
test('Codex auto-archive retains lease; scoped MCP release fences old thread and handoff retires its successor',async t=>{
  const f=await fixture(t),rt=await createMcpRuntime({configDir:f.root,config:f.config,adapters:{desktopClient:{call:async()=>{}}}});
  const app=rt.adapters.codex,{rpc,calls}=appFixture(f.config);app.connect=async()=>rpc;
  const run=opts=>rt.callTool('codex_worker_run',{scope:'s',prompt:'go',syncWaitSec:0,...opts});
  const finish=async j=>{const params={threadId:j.threadId,turnId:j.turnId};
    rpc.emit('notification',{method:'item/completed',params:{...params,item:{type:'agentMessage',text:'done'}}});
    rpc.emit('notification',{method:'turn/completed',params:{...params,turn:{id:j.turnId,status:'completed'}}});
    return app.status('s',j.jobId,{waitSec:2});};
  const ctl=(action,params={})=>rt.callTool('codex_worker_control',{action,scope:'s',repoPath:f.repo,...params});
  const j=await run({mode:'coding',repo:f.repo,project:'example'});await assert.rejects(ctl('release_slot',{threadId:j.threadId}),/active/);
  await finish(j);assert.equal(calls.at(-1).method,'thread/archive');assert.equal((await ctl('list_slots')).slots[0].status,'busy');
  const next=await run({threadId:j.threadId,keepOpen:true});assert.deepEqual(calls.slice(-2).map(c=>c.method),['thread/unarchive','turn/start']);assert.equal(next.worktreePath,j.worktreePath);await finish(next);
  assert.equal(calls.at(-1).method,'turn/start');await assert.rejects(ctl('release_slot',{scope:'alien',threadId:j.threadId}));
  const released=await ctl('release_slot',{worktreePath:j.worktreePath});assert.equal(released.status,'idle');
  const other=await run({mode:'coding',repo:f.repo});assert.equal(other.worktreePath,j.worktreePath);await assert.rejects(run({threadId:j.threadId}),/owned/);
  await finish(other);await ctl('handoff_to_desktop',{threadId:other.threadId,card:{goal:'review',decisions_and_rejections:[],anchors:[],blockers:[],next_action:'inspect'}});const [end]=(await ctl('list_slots')).slots;
  assert.deepEqual([end.status,end.retired,end.handedOff],['retired',true,true]);await assert.rejects(run({threadId:other.threadId}),/owned/);
  const history=await rows(join(f.layout.archiveDir('codex'),'index.jsonl'));assert.equal(history.length,3);
});

test('Codex default hub, terminal status exclusions, disabled archive and uncertain writers',async t=>{
  const f=await fixture(t),{run,finish,calls,app,rpc}=appFixture({...f.config,archiveEnabled:false});
  for(const [opts,status,text,expected] of [[{},'failed','','failed'],[{},'interrupted','','cancelled'],[{},'completed','','noResult'],[{ephemeral:true},'completed','yes','answered']]){
    const j=await run({repoPath:f.repo,...opts});assert.equal((await finish(j,status,text)).status,expected);
  }
  assert.equal(calls.find(c=>c.method==='thread/start').params.cwd,f.layout.codexHub);assert.ok(!calls.some(c=>c.method==='thread/archive'));
  const active=await run({mode:'coding',repo:f.repo});rpc.emit('disconnect',Error('lost'));assert.equal((await app.status('s',active.jobId)).status,'unknownSubmission');
  await assert.rejects(app.releaseSlot(active.threadId,{scope:'s'}),/active/);await missing(f.layout.archiveDir('codex'));
});

function mockCli(){const starts=[];return {starts,locate:async()=>({available:true,bin:'mock'}),start(_bin,args,opts){
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stderr:new PassThrough(),stdout:new PassThrough()});starts.push({args,opts,child});return child;}};}
test('Claude read scopes, builder slot lifecycle with dirty files, and DSH isolated/explicit cwd',async t=>{
  const f=await fixture(t),mock=mockCli(),cli=new ClaudeAdapter({config:f.config,...mock});
  async function run(adapter,args,output,check){const j=await adapter.run('s',{repoPath:f.repo,prompt:'go',syncWaitSec:0,...args});const launched=mock.starts.at(-1);await check(launched,j);
    launched.child.stdout.end(output);launched.child.emit('close',0);
    // Closing the mock process starts asynchronous slot release and archiving.
    const result=await adapter.status('s',j.jobId,{waitSec:30});
    assert.equal(result.status,'answered',`expected completion after close, got ${result.status}`);
    return result;}
  const out='{"result":"done","session_id":"sid"}';
  await run(cli,{readOnly:true,addDirs:[f.home]},out,({args,opts})=>{assert.deepEqual(args.slice(-4),['--add-dir',f.repo,'--add-dir',f.home]);assert.equal(opts.cwd,f.layout.claudeDir);assert.equal(opts.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD,'1');});
  const job=await run(cli,{role:'builder'},out,async({opts},j)=>{assert.equal(opts.cwd,j.worktreePath);assert.equal(j.slotIndex,1);await writeFile(join(opts.cwd,'scratch.ignored'),'keep');});
  assert.equal((await listSlots({...f,agent:'claude'}))[0].status,'idle');assert.equal(await readFile(join(job.worktreePath,'scratch.ignored'),'utf8'),'keep');
  await run(cli,{role:'builder'},out,(_,j)=>assert.equal(j.slotIndex,2));
  const dsh=new DshAdapter({config:f.config,...mock});for(const dir of [undefined,f.repo])await run(dsh,{cwd:dir,gitDir:f.repo},'{"type":"final","text":"done"}\n',({args,opts})=>{assert.equal(opts.cwd,dir??f.layout.dshDir);assert.deepEqual(args.slice(-3),['--add-dir',f.repo,'-']);});
  assert.equal((await rows(join(f.layout.archiveDir('claude'),'index.jsonl'))).length,3);assert.equal((await rows(join(f.layout.archiveDir('dsh'),'index.jsonl'))).length,2);
});

test('AGY non-builder answers and errors are redacted; dispatch, stage and archive are durable',async t=>{
  const f=await fixture(t),records=[];let fail=false;
  const agy=new AgyAdapter({config:f.config,ledger:{append:async(id,e)=>records.push([id,e])},locate:async()=>({available:true}),invoke:async()=>{if(fail)throw Error('sk-private');return '{"result":"Bearer secret"}';}});
  const request={prompt:'sk-private',repoPath:f.repo};assert.equal((await agy.run('s',request)).answer,'Bearer [REDACTED]');fail=true;assert.equal((await agy.run('s',request)).error,'[REDACTED]');
  assert.deepEqual(records.map(([,e])=>e.type),['dispatch','stage','dispatch','stage']);const history=await rows(join(f.layout.archiveDir('antigravity'),'index.jsonl'));assert.deepEqual(history.map(x=>x.status),['answered','failed']);
});

test('legacy cleanup protects hub, dirty and handed-off worktrees and reports slots without leasing them',async t=>{
  const f=await fixture(t),legacyRoot=join(f.root,'legacy'),group=join(legacyRoot,'p');await mkdir(group,{recursive:true});
  const make=(path)=>createWorktree({repo:f.repo,path});const clean=await make(join(group,'clean')),dirty=await make(join(group,'dirty')),off=await make(join(group,'off'));
  const hub=join(legacyRoot,'backup-codex-agy-hub');await mkdir(hub);const protectedTree=await make(join(hub,'protected'));
  await writeFile(join(dirty.path,'x.ignored'),'keep');await handoffToDesktop(off);await acquireSlot(f);
  const args={...parseCleanupArgs(['--legacy-root',legacyRoot]),home:f.home};assert.equal(args.apply,false);
  const dry=await runCleanup(args);assert.deepEqual(dry.worktrees.candidates,[clean.path]);await access(clean.path);assert.equal(dry.slots[0].status,'busy');
  const {workspace}=await doctor({config:{...f.config,legacyRoot},locate:async()=>({available:false}),invoke:async()=>'git',desktop:{health:async()=>({})}});assert.equal(workspace.legacyWorktreesCount,3);
  const done=await runCleanup({...args,apply:true});assert.deepEqual(done.worktrees.pruned,[clean.path]);await missing(clean.path);
  for(const tree of [dirty,off,protectedTree])await access(tree.path);
});

test('a continuation waiting for unarchive excludes both release and a competing turn',async t=>{
  const f=await fixture(t),{app,run,rpc,finish,calls}=appFixture(f.config);
  const j=await run({mode:'coding',repo:f.repo});await finish(j);
  const entered=Promise.withResolvers(),resume=Promise.withResolvers(),call=rpc.call.bind(rpc);
  rpc.call=async(method,params)=>{if(method==='thread/unarchive'){entered.resolve();await resume.promise;}return call(method,params);};
  const continuing=run({threadId:j.threadId});await entered.promise;
  await assert.rejects(app.releaseSlot(j.worktreePath,{scope:'s'}),/active/);await assert.rejects(run({threadId:j.threadId}),/busy/);
  resume.resolve();const second=await continuing;await finish(second);await app.releaseSlot(j.threadId,{scope:'s'});
  assert.equal(calls.filter(c=>c.method==='turn/start').length,2);
});

test('failed thread setup relinquishes a new slot; unsupported archive RPC does not fail the task',async t=>{
  const f=await fixture(t),{run,finish,app,rpc}=appFixture(f.config),call=rpc.call.bind(rpc);
  rpc.call=(method,params)=>{if(method==='thread/name/set')throw Error('name rejected');return call(method,params);};
  await assert.rejects(run({mode:'coding',repo:f.repo}),/name rejected/);assert.equal((await listSlots(f))[0].status,'idle');
  rpc.call=(method,params)=>{if(method==='thread/archive')throw Error('unsupported');return call(method,params);};
  const j=await run({mode:'coding',repo:f.repo});assert.equal(j.slotIndex,1);assert.equal((await finish(j)).status,'answered');await app.releaseSlot(j.threadId,{scope:'s'});
});

test('a stale thread cannot resume after its persisted lease generation is replaced',async t=>{
  const f=await fixture(t),{run,finish,calls,app}=appFixture(f.config);
  const j=await run({mode:'coding',repo:f.repo});await finish(j);
  await releaseSlot({...f,slotIndex:j.slotIndex,jobId:j.jobId});const replacement=await acquireSlot({...f,jobId:'replacement'});
  assert.equal(replacement.worktree.path,j.worktreePath);await assert.rejects(run({threadId:j.threadId}),/lease/);
  await assert.rejects(app.releaseSlot(j.threadId,{scope:'s'}));assert.equal(calls.filter(c=>c.method==='turn/start').length,1);
  assert.equal((await listSlots(f))[0].jobId,'replacement');
});

test('桌面交接卡按显式项目、线程仓库、工作目录或 Git 目录归档，未知时留在全局',async t=>{
  const f=await fixture(t),rt=await createMcpRuntime({configDir:f.root,config:{...f.config,telemetryHome:f.root},adapters:{desktopClient:{call:async()=>{}}}});
  const app=rt.adapters.codex,{rpc}=appFixture(f.config);app.connect=async()=>rpc;
  const card={goal:'交接',decisions_and_rejections:[],anchors:[],blockers:[],next_action:'确认'};
  const transfer=async (threadId,params,meta)=>{
    app.threads.set(threadId,{scope:'测试',...meta});
    return (await rt.callTool('codex_worker_control',{action:'handoff_to_desktop',threadId,scope:'测试',card,...params})).card.id;
  };
  const explicit=await transfer('显式项目',{repoPath:f.repo},{cwd:f.root});
  const remembered=await transfer('线程仓库',{},{repoPath:f.repo,cwd:f.root});
  const fromCwd=await transfer('工作目录',{cwd:f.repo},{});
  const fromGitDir=await transfer('Git 目录',{gitDir:join(f.repo,'.git')},{});
  const legacy=await transfer('未知归属',{},{cwd:f.root});
  const list=async args=>(await rt.callTool('agent_orchestrate',{action:'handoff_list',...args})).cards;
  assert.deepEqual((await list({})).map(c=>c.id),[legacy]);
  assert.deepEqual((await list({repoPath:f.repo})).filter(c=>c.projectKnown!==false).map(c=>c.id),[explicit,remembered,fromCwd,fromGitDir]);
});
