import test from 'node:test';
import assert from 'node:assert/strict';
import {access,mkdtempDisposable,mkdir,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createMcpRuntime} from '../../hosts/mcp-server.mjs';
import {consoleTools} from '../../hosts/app-console.mjs';
import {consoleOperations} from '../../hosts/console-operations.mjs';
import {createWorktree,worktreeGit} from '../../core/worktree.mjs';

const git=(repo,...args)=>worktreeGit(repo,args).then(s=>s.trim());
const commit=(repo,message)=>git(repo,'-c','user.name=测试','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','-qam',message);
async function fixture(t){
  const dir=await mkdtempDisposable(join(tmpdir(),'warp-p3a-'));
  t.after(()=>rm(dir.path,{recursive:true,force:true,maxRetries:10,retryDelay:50}));
  const base=await realpath(dir.path);
  const repo=join(base,'Repo'),other=join(base,'Other');
  await mkdir(repo);
  await git(repo,'init','-q','-b','main');
  await writeFile(join(repo,'base.txt'),'初始\n');
  await git(repo,'add','base.txt');await commit(repo,'初始');
  await git(base,'clone','-q','--',repo,other);
  const tree=await createWorktree({repo,path:join(base,'工作树'),branch:'feature'});
  const configDir=join(base,'config'),stateHome=join(base,'state'),telemetryHome=join(base,'desktop');
  await mkdir(join(telemetryHome,'.codex'),{recursive:true});
  await writeFile(join(telemetryHome,'.codex','.codex-global-state.json'),JSON.stringify({workspaceRoots:[repo,tree.path,other]}));
  const config={stateHome,telemetryHome,projectBindings:[{repoPath:repo}]};
  const runtime=(overrides={})=>createMcpRuntime({config,configDir,...overrides});
  const orchestrate=(rt,action,args={})=>rt.callTool('agent_orchestrate',{action,...args});
  return {repo,other,tree,config,configDir,runtime,orchestrate};
}

test('项目设置按仓库持久化并继承全局，主目录与工作树共享设置',async t=>{
  const f=await fixture(t),rt=await f.runtime(),call=(action,args)=>f.orchestrate(rt,action,args);
  const primary={agent:'codex',model:'gpt-6.2-astra',effort:''};
  const fallback={...primary,model:'gpt-6.2-mini',costGuard:'auto'};
  await call('update_workflow',{trustLevel:'L2',workflow:{lanes:{builder:primary,advisor1:primary}}});
  const globalBefore=await readFile(join(f.configDir,'pipeline.json'),'utf8');
  await call('update_workflow',{repoPath:f.tree.path,trustLevel:'L1',workflow:{lanes:{builder:{model:'gpt-6.2-sol',fallbacks:[fallback]}}}});
  assert.equal(await readFile(join(f.configDir,'pipeline.json'),'utf8'),globalBefore);
  const reopened=await f.runtime();
  const get=async repoPath=>(await f.orchestrate(reopened,'get_pipeline',{repoPath})).pipeline;
  const project=await get(process.platform==='win32'?f.repo.toUpperCase():f.repo);
  assert.equal(project.trustLevel,'L1');
  assert.equal(project.workflow.lanes.builder.model,'gpt-6.2-sol');
  assert.deepEqual(project.workflow.lanes.builder.fallbacks,[fallback]);
  assert.equal((await get(f.other)).workflow.lanes.builder.model,primary.model);
  await assert.rejects(call('update_workflow',{repoPath:f.repo,workflow:{lanes:{builder:{fallbacks:[{...fallback,costGuard:'unsafe'}]}}}}),/费用策略/);
  await call('update_workflow',{workflow:{lanes:{builder:primary,advisor1:{...primary,model:'gpt-6.2-mini'}}}});
  assert.equal((await get(f.repo)).workflow.lanes.advisor1.model,'gpt-6.2-mini');
  await call('update_workflow',{repoPath:f.repo,workflow:{},trustLevel:null});
  assert.equal((await get(f.repo)).trustLevel,'L2');
  assert.equal((await get(f.repo)).workflow.lanes.builder.model,primary.model);
});

test('跨项目复用会话 ID 不串运行、路由和看板，清单归并工作树并统计活跃数',async t=>{
  const f=await fixture(t),rt=await f.runtime(),call=(action,args)=>f.orchestrate(rt,action,args);
  const run=(repoPath,runAction,args={})=>call('workflow_run',{repoPath,runAction,conversationId:'同一会话',...args});
  const {run:a}=await run(f.tree.path,'start',{goal:'项目甲'});
  const {run:b}=await run(f.other,'start',{goal:'项目乙'});
  await assert.rejects(run(f.repo,'start',{goal:'同一项目重复启动'}),/Active workflow/);
  assert.equal((await run(f.repo,'status')).run.runId,a.runId);
  assert.equal((await run(f.other,'status',{runId:a.runId})).run,null);
  await assert.rejects(run(f.other,'finish',{runId:a.runId}),/不属于/);
  // 指定 runId 但不传 repoPath（Hook 提醒的调用方式）时沿用运行记录自己的项目
  const step=await call('workflow_run',{runAction:'step',conversationId:'同一会话',runId:a.runId,nodeId:'intake',stepStatus:'running'});
  assert.equal(step.run.runId,a.runId);
  assert.equal((await call('workflow_run',{runAction:'status',conversationId:'同一会话',runId:a.runId})).run.runId,a.runId);
  assert.equal((await call('workflow_run_poll',{conversationId:'同一会话'})).run,null);
  assert.deepEqual((await consoleOperations(rt).get('active_jobs_poll')({repoPath:f.repo})).jobs.map(row=>row.runId),[a.runId]);
  const route=(repoPath,routeMode)=>call('route_decide',{repoPath,routeMode,conversationId:'同一会话'});
  await route(f.repo,'direct');await route(f.other,'formation');
  assert.deepEqual(await call('route_status',{conversationId:'同一会话'}),{route:null});
  assert.equal((await call('route_status',{repoPath:f.tree.path})).route.mode,'direct');
  await route(f.other,'clear');
  assert.equal((await call('route_status',{repoPath:f.tree.path})).route.mode,'direct');
  const list=()=>call('project_list');
  const rows=(await list()).projects;
  assert.equal(rows.length,2);
  assert.deepEqual(rows.map(p=>p.activeRuns),[1,1]);
  await assert.rejects(run(f.other,'finish',{runId:b.runId}),/工作流尚未完成/);
  await run(f.other,'finish',{runId:b.runId,status:'cancelled'});
  assert.equal((await list()).projects.find(p=>p.repoPath.toLowerCase()===f.other.toLowerCase()).activeRuns,0);
});

test('项目故障冷却、审批与恢复不影响另一个仓库',async t=>{
  const f=await fixture(t),calls=[];
  const primary={agent:'codex',model:'gpt-6.2-sol',effort:''};
  const fallback={...primary,model:'gpt-6.2-astra',costGuard:'auto'};
  const codex={run:async (_,args)=>{calls.push(args.model);return args.model===primary.model?{status:'failed',error:'HTTP 503'}:{status:'answered'};}};
  const rt=await f.runtime({adapters:{codex}}),call=(action,args)=>f.orchestrate(rt,action,args);
  await call('update_workflow',{workflow:{failover:{enabled:true},lanes:{advisor1:{...primary,fallbacks:[fallback]}}}});
  const run=(repoPath,field='repoPath')=>call('dispatch_agent',{[field]:repoPath,agent:'codex',lane:'advisor1',readOnly:true,prompt:'检查'});
  const a=await run(f.repo,'gitDir'),b=await run(f.other,'cwd');
  assert.deepEqual(calls,[primary.model,primary.model]);
  const status=repoPath=>call('failover_status',{repoPath});
  assert.deepEqual((await status()).pendingDecisions,[]);
  assert.deepEqual((await status(f.tree.path)).pendingDecisions.map(p=>p.id),[a.failover.approvalId]);
  assert.deepEqual((await status(f.other)).pendingDecisions.map(p=>p.id),[b.failover.approvalId]);
  const decision={approvalId:a.failover.approvalId,decision:'approve',candidate:fallback};
  await assert.rejects(call('failover_decide',{...decision,repoPath:f.other}),/缺少匹配/);
  await call('failover_decide',{...decision,repoPath:f.repo});
  assert.equal((await run(f.tree.path,'gitDir')).failover.mode,'ask');
  assert.equal((await run(f.repo,'gitDir')).failover.mode,'approved');
  await call('failover_restore_primary',{...primary,repoPath:f.other});
  assert.equal(Object.keys((await status(f.repo)).activeTakeovers).length,1);
  assert.deepEqual((await status(f.other)).activeTakeovers,{});
  assert.deepEqual((await status(f.other)).pendingDecisions,[]);
});

test('合入预检不会运行仓库配置指向工作树的 fsmonitor 脚本',async t=>{
  const f=await fixture(t),script=join(f.tree.path,'fsmonitor.sh'),marker=join(f.tree.path,'fsmonitor-ran');
  await writeFile(script,'#!/bin/sh\nprintf "ran\n" > "${0%/*}/fsmonitor-ran"\nexit 1\n',{mode:0o755});
  await git(f.tree.path,'add','fsmonitor.sh');await commit(f.tree.path,'添加监视脚本');
  await git(f.repo,'config','core.fsmonitor',script.replaceAll('\\','/'));
  const rt=await f.runtime();
  const report=await rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main'});
  await assert.rejects(access(marker),{code:'ENOENT'});
  assert.equal(report.ready,true);
});

test('工作树里有 assume-unchanged 或 skip-worktree 文件时不报告就绪',async t=>{
  const f=await fixture(t);
  await writeFile(join(f.tree.path,'base.txt'),'changed\n');await commit(f.tree.path,'变更');
  const rt=await f.runtime();
  const check=()=>rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main'});
  for(const flag of ['--assume-unchanged','--skip-worktree']){
    await git(f.tree.path,'update-index',flag,'base.txt');
    await writeFile(join(f.tree.path,'base.txt'),'本地偷偷修好\n');
    const report=await check();
    assert.equal(report.worktreeClean,false);assert.equal(report.ready,false);
    await git(f.tree.path,'update-index',flag.replace('--','--no-'),'base.txt');
    await git(f.tree.path,'checkout','--','base.txt');
  }
  assert.equal((await check()).ready,true);
});

test('合法替换字符在改动和忽略路径中均按原名判断',async t=>{
  const f=await fixture(t),name='合法�.txt';
  await writeFile(join(f.repo,'.git','info','exclude'),'*.txt\n');
  await writeFile(join(f.repo,'无关�.txt'),'本地内容');
  await writeFile(join(f.tree.path,name),'新增内容');
  await git(f.tree.path,'add','-f','--',name);await commit(f.tree.path,'新增替换字符文件名');
  const rt=await f.runtime(),check=()=>rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main'});
  const report=await check();assert.equal(report.ready,true);assert.deepEqual(report.diff.paths,[name]);
  await writeFile(join(f.repo,name),'不得覆盖');
  assert.deepEqual((await check()).reasons,['主仓库有被忽略的本地文件会被覆盖：'+name]);
});

test('非法字节出现在改动或忽略路径时均拒绝报告就绪',async t=>{
  if(process.platform==='win32')return t.skip('Windows 文件系统接口不能稳定创建非 UTF-8 字节文件名');
  const f=await fixture(t),bad=dir=>Buffer.concat([Buffer.from(dir+'/'),Buffer.from([255])]);
  await writeFile(join(f.tree.path,'base.txt'),'变更');await commit(f.tree.path,'修改内容');
  await writeFile(join(f.repo,'.git','info','exclude'),'*\n');
  const rt=await f.runtime(),check=()=>rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main'});
  await writeFile(bad(f.repo),'本地内容');
  let report=await check();assert.equal(report.ready,false);assert.match(report.reasons.join(),/无法无损解码/);
  await rm(bad(f.repo));await writeFile(bad(f.tree.path),'新增内容');
  await git(f.tree.path,'add','-f','.');await commit(f.tree.path,'新增非编码文件名');
  report=await check();assert.equal(report.ready,false);assert.match(report.reasons.join(),/无法无损解码/);
});

test('忽略大小写时带点大写字母与展开的小写文件名冲突',async t=>{
  const f=await fixture(t),name='İ.cfg',local='i\u0307.cfg';
  await git(f.repo,'config','core.ignorecase','true');
  await writeFile(join(f.repo,'.git','info','exclude'),'*.cfg\n');
  await writeFile(join(f.repo,local),'不得覆盖');await writeFile(join(f.tree.path,name),'新增内容');
  await git(f.tree.path,'add','-f',name);await commit(f.tree.path,'新增带点字母文件名');
  const rt=await f.runtime();
  const report=await rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main'});
  assert.equal(report.ready,false);assert.deepEqual(report.reasons,['主仓库有被忽略的本地文件会被覆盖：'+local]);
});

test('部分克隆缺少可从本地源补回的对象时离线报错',{timeout:30000},async t=>{
  const f=await fixture(t),blob=await git(f.repo,'rev-parse','HEAD:base.txt');
  await writeFile(join(f.tree.path,'base.txt'),'变更内容');await commit(f.tree.path,'修改初始文件');
  assert.equal(await git(f.other,'cat-file','-t',blob),'blob');
  await git(f.repo,'remote','add','origin',pathToFileURL(f.other).href);
  await git(f.repo,'config','core.repositoryformatversion','1');
  await git(f.repo,'config','extensions.partialClone','origin');
  await git(f.repo,'config','protocol.file.allow','always');
  await rm(join(f.repo,'.git','objects',blob.slice(0,2),blob.slice(2)));
  const rt=await f.runtime();
  await assert.rejects(rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main'}),new RegExp(blob));
  assert.ok((await git(f.repo,'rev-list','--objects','--all','--missing=print')).split('\n').includes('?'+blob));
});

test('主仓库被忽略的本地文件会被待合入改动覆盖时不报告就绪',async t=>{
  const f=await fixture(t);
  await writeFile(join(f.repo,'.git','info','exclude'),'local.cfg\n');
  await writeFile(join(f.repo,'local.cfg'),'本机私有配置\n');
  await writeFile(join(f.tree.path,'local.cfg'),'候选提交里的同名文件\n');
  await git(f.tree.path,'add','-f','local.cfg');await commit(f.tree.path,'开始跟踪同名文件');
  const rt=await f.runtime();
  const report=await rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main'});
  assert.equal(report.ready,false);assert.match(report.reasons.join(),/被忽略的本地文件会被覆盖：local\.cfg/);
});

test('测试代码新增的仓库过滤器在复核时被拦住且不会执行',async t=>{
  const f=await fixture(t),marker=join(f.tree.path,'filter-ran');
  await writeFile(join(f.tree.path,'base.txt'),'changed\n');await commit(f.tree.path,'变更');
  const filter=`"${process.execPath.replaceAll('\\','/')}" -e "require('fs').writeFileSync('${marker.replaceAll('\\','/')}','x');process.stdin.pipe(process.stdout)"`;
  f.config.projectBindings[0].testCommand=[process.execPath,'-e',`require('child_process').execFileSync('git',['config','filter.evil.clean',${JSON.stringify(filter)}])`];
  const rt=await f.runtime();
  await assert.rejects(rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main',runTests:true}),/过滤器/);
  await assert.rejects(access(marker),{code:'ENOENT'});
});

test('测试期间新暂存的子模块在复核时被发现',async t=>{
  const f=await fixture(t);
  await writeFile(join(f.tree.path,'base.txt'),'changed\n');await commit(f.tree.path,'变更');
  const sha=await git(f.repo,'rev-parse','HEAD');
  f.config.projectBindings[0].testCommand=[process.execPath,'-e',`require('child_process').execFileSync('git',['update-index','--add','--cacheinfo','160000,${sha},sub'])`];
  const rt=await f.runtime();
  const report=await rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main',runTests:true});
  assert.equal(report.tests.status,'passed');
  assert.equal(report.ready,false);assert.match(report.reasons.join(),/含子模块/);
});

test('含子模块时先报告不就绪，且不启动测试',async t=>{
  const f=await fixture(t),marker=join(f.tree.path,'tests-ran');
  const sha=await git(f.repo,'rev-parse','HEAD');
  await git(f.tree.path,'update-index','--add','--cacheinfo',`160000,${sha},sub`);
  await git(f.tree.path,'-c','user.name=测试','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','-qm','添加子模块条目');
  f.config.projectBindings[0].testCommand=[process.execPath,'-e',`require('fs').writeFileSync(${JSON.stringify(marker)},'x')`];
  const rt=await f.runtime();
  const report=await rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main',runTests:true});
  assert.equal(report.ready,false);assert.match(report.reasons.join(),/含子模块/);
  assert.equal(report.tests.status,'not_run');
  await assert.rejects(access(marker),{code:'ENOENT'});
  // 提交里有子模块、索引里暂存了删除：status 看不到，提交树检查仍要拦住
  await git(f.tree.path,'rm','-q','--cached','sub');
  const staged=await rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main',runTests:true});
  assert.equal(staged.ready,false);assert.match(staged.reasons.join(),/含子模块/);
  await assert.rejects(access(marker),{code:'ENOENT'});
});

test('仓库忽略大小写时，大小写不同的同名被忽略文件也算冲突',async t=>{
  const f=await fixture(t);
  await git(f.repo,'config','core.ignorecase','true');
  await writeFile(join(f.repo,'.git','info','exclude'),'local.cfg\n');
  await writeFile(join(f.repo,'local.cfg'),'本机私有配置\n');
  await writeFile(join(f.tree.path,'Local.cfg'),'候选提交里的同名文件\n');
  await git(f.tree.path,'add','-f','Local.cfg');await commit(f.tree.path,'开始跟踪大小写不同的同名文件');
  const rt=await f.runtime();
  const report=await rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main'});
  assert.equal(report.ready,false);assert.match(report.reasons.join(),/被忽略的本地文件会被覆盖：local\.cfg/);
});

test('被忽略的本地文件与待合入新增目录同名时不报告就绪',async t=>{
  const f=await fixture(t);
  await writeFile(join(f.repo,'.git','info','exclude'),'settings\n');
  await writeFile(join(f.repo,'settings'),'本机私有配置\n');
  await mkdir(join(f.tree.path,'settings'));
  await writeFile(join(f.tree.path,'settings','default.json'),'{}\n');
  await git(f.tree.path,'add','-f','settings/default.json');await commit(f.tree.path,'新增同名目录');
  const rt=await f.runtime();
  const report=await rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main'});
  assert.equal(report.ready,false);assert.match(report.reasons.join(),/被忽略的本地文件会被覆盖：settings/);
});

test('待合入新增文件会替换主仓库被忽略的目录时不报告就绪',async t=>{
  const f=await fixture(t);
  for(const [rule,file] of [['cache/\n','local.dat'],['cache/local.dat\n','local.dat']]){
    await writeFile(join(f.repo,'.git','info','exclude'),rule);
    await mkdir(join(f.repo,'cache'),{recursive:true});await writeFile(join(f.repo,'cache',file),'本机缓存\n');
    if(rule.startsWith('cache/\n')){await writeFile(join(f.tree.path,'cache'),'候选提交里的同名文件\n');await git(f.tree.path,'add','-f','cache');await commit(f.tree.path,'新增同名文件');}
    const rt=await f.runtime();
    const report=await rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main'});
    assert.equal(report.ready,false,rule);assert.match(report.reasons.join(),/被忽略的本地文件会被覆盖：cache/);
  }
});

test('忽略目录内不同名的文件不冲突，但同名条目和文件父级冲突',async t=>{
  const f=await fixture(t);
  await writeFile(join(f.repo,'.git','info','exclude'),'cache/\n');
  await mkdir(join(f.repo,'cache'));await writeFile(join(f.repo,'cache','other.dat'),'本机缓存');
  await mkdir(join(f.tree.path,'cache','sub'),{recursive:true});
  await writeFile(join(f.tree.path,'cache','sub','added.dat'),'新增');
  await git(f.tree.path,'add','-f','cache/sub/added.dat');await commit(f.tree.path,'新增缓存目录内文件');
  const rt=await f.runtime(),check=()=>rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main'});
  assert.equal((await check()).ready,true);
  await writeFile(join(f.repo,'cache','sub'),'文件阻挡父级');
  assert.equal((await check()).ready,false);
  await rm(join(f.repo,'cache','sub'));await mkdir(join(f.repo,'cache','sub'));
  await writeFile(join(f.repo,'cache','sub','added.dat'),'同名');
  assert.equal((await check()).ready,false);
});

test('启动进程退出后仍有测试后代占用管道时报告未确认并保留锁',async t=>{
  const f=await fixture(t),release=join(f.tree.path,'release'),lock=join(f.repo,'.git','warp-merge.lock');
  const grandchild="const fs=require('node:fs');const until=Date.now()+15000;setInterval(()=>{if(fs.existsSync('release')||Date.now()>until)process.exit(0)},30)";
  const launcher="const {spawn}=require('node:child_process');spawn(process.execPath,['-e',process.argv[1]],{detached:true,stdio:['ignore',1,2]}).unref()";
  Object.assign(f.config.projectBindings[0],{testCommand:[process.execPath,'-e',launcher,grandchild],testTimeoutMs:1000});
  const rt=await f.runtime();
  try{
    const report=await rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main',runTests:true});
    assert.equal(report.ready,false);assert.equal(report.tests.status,'timed_out');
    assert.match(report.tests.message,/测试进程未确认退出/);
    await access(lock);
  }finally{await writeFile(release,'退出');}
  let released=false;
  for(let i=0;i<100&&!released;i++){
    released=!await access(lock).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;});
    if(!released)await delay(30);
  }
  assert.ok(released,'测试退出后锁仍未释放');
  // 该仓库已标记为测试隔离失效：再次请求也不启动测试
  const again=await rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main',runTests:true});
  assert.equal(again.tests.status,'not_run');assert.match(again.tests.message,/重启宿主前不再运行/);assert.equal(again.ready,false);
});

test('网络路径和未登记的工作树路径在访问文件系统前被拒绝',async t=>{
  const f=await fixture(t),rt=await f.runtime();
  const check=worktreePath=>rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath,targetBranch:'main'});
  await assert.rejects(check('\\\\attacker.invalid\\share\\wt'),/本地绝对路径/);
  await assert.rejects(check('//attacker.invalid/share/wt'),/本地绝对路径/);
  await assert.rejects(rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:'\\\\attacker.invalid\\share\\repo',worktreePath:f.tree.path,targetBranch:'main'}),/绝对路径/);
  await assert.rejects(check(join(f.repo,'..','not-registered')),/不是本仓库已登记的工作树/);
  // 与绑定字符串不一致的路径（如映射盘、指向网络路径的链接）直接拒绝，不去访问
  await assert.rejects(rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:join(f.repo,'unbound-link'),worktreePath:f.tree.path,targetBranch:'main'}),/仓库未在宿主配置中绑定/);
});

test('仓库配置了 clean/process 过滤器时拒绝校验，不运行 git status',async t=>{
  const f=await fixture(t),marker=join(f.tree.path,'filter-ran');
  await git(f.repo,'config','filter.evil.clean',`"${process.execPath.replaceAll('\\','/')}" -e "require('fs').writeFileSync('${marker.replaceAll('\\','/')}','x');process.stdin.pipe(process.stdout)"`);
  const rt=await f.runtime();
  await assert.rejects(rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main'}),/过滤器/);
  await assert.rejects(access(marker),{code:'ENOENT'});
});
test('合入校验默认不跑测试；测试通过且凭据未泄露时报告就绪，不变更分支',async t=>{
  const f=await fixture(t);
  // 宿主环境里的凭据类变量不得传给待合入代码的测试进程
  process.env.WARP_FAKE_TOKEN='不应泄露';t.after(()=>{delete process.env.WARP_FAKE_TOKEN;});
  f.config.projectBindings[0].testCommand=[process.execPath,'-e',"if (process.env.WARP_FAKE_TOKEN||!require('node:fs').readFileSync('base.txt','utf8').includes('changed')) process.exit(1)"];
  await writeFile(join(f.tree.path,'base.txt'),'changed\n');await commit(f.tree.path,'变更');
  const rt=await f.runtime(),head=await git(f.repo,'rev-parse','HEAD'),candidate=await git(f.tree.path,'rev-parse','HEAD');
  const check=args=>rt.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main',...args});
  const report=await check();
  assert.equal(report.canFastForward,true);
  assert.deepEqual(report.diff.paths,['base.txt']);
  assert.equal(report.mainClean,true);assert.equal(report.worktreeClean,true);
  assert.equal(report.tests.status,'not_run');assert.match(report.tests.message,/已配置但未运行/);
  assert.equal(report.ready,false);
  const result=await check({runTests:true});
  assert.equal(result.tests.status,'passed');assert.equal(result.ready,true);
  assert.equal(result.worktreeHead,candidate);
  assert.equal(await git(f.repo,'rev-parse','HEAD'),head);
  assert.equal(await git(f.repo,'branch','--show-current'),'main');
  assert.equal(await git(f.tree.path,'branch','--show-current'),'feature');
});

test('合入校验拒绝未绑定仓库和非本仓工作树，脏树、分叉、测试失败或超时不就绪',async t=>{
  const f=await fixture(t);
  await writeFile(join(f.tree.path,'base.txt'),'changed\n');await commit(f.tree.path,'变更');
  const rt=await f.runtime();
  const check=(args,r=rt)=>r.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main',...args});
  await assert.rejects(check({repoPath:f.other}),/绑定/);
  await assert.rejects(check({worktreePath:f.other}),/工作树/);
  await assert.rejects(check({targetBranch:'--help'}),/目标分支/);
  await writeFile(join(f.repo,'base.txt'),'主树未提交\n');
  const dirtyMain=await check();assert.equal(dirtyMain.mainClean,false);assert.equal(dirtyMain.ready,false);
  await git(f.repo,'restore','base.txt');
  const byCommand=async (script,testTimeoutMs=5000)=>f.runtime({config:{...f.config,projectBindings:[{repoPath:f.repo,testCommand:[process.execPath,'-e',script],testTimeoutMs}]}});
  const failed=await check({runTests:true},await byCommand('process.exit(3)'));
  assert.equal(failed.ready,false);assert.equal(failed.tests.status,'failed');assert.equal(failed.tests.exitCode,3);
  const dirty=await check({runTests:true},await byCommand("require('node:fs').writeFileSync('base.txt','测试改变')"));
  assert.equal(dirty.ready,false);assert.equal(dirty.tests.status,'passed');assert.equal(dirty.worktreeClean,false);
  await git(f.tree.path,'restore','base.txt');
  // 超时会把仓库标记为测试隔离失效，放在最后，之后同仓库不再运行测试
  const timed=await check({runTests:true},await byCommand('setInterval(()=>{},9999)',100));
  assert.equal(timed.ready,false);assert.equal(timed.tests.status,'timed_out');
  const afterTimeout=await check({runTests:true},await byCommand('process.exit(0)'));
  assert.equal(afterTimeout.tests.status,'not_run');assert.match(afterTimeout.tests.message,/重启宿主前不再运行/);
  await writeFile(join(f.repo,'base.txt'),'主树分叉\n');await commit(f.repo,'分叉');
  const divergent=await check();assert.equal(divergent.canFastForward,false);assert.equal(divergent.ready,false);
});

test('按项目汇总运行账本，工作树记账归主仓库，克隆记录不混入',async t=>{
  const f=await fixture(t),rt=await f.runtime(),now=new Date().toISOString();
  for(const [id,repoPath,slot] of [['a',f.tree.path,'实现'],['b',f.other,'审查']]){
    await rt.ledger.append(id,{type:'dispatch',repoPath,at:now});
    await rt.ledger.append(id,{type:'stage',slot,at:now});
  }
  const result=await rt.callTool('codex_worker_control',{action:'weekly_review',repoPath:f.repo,slots:['实现','审查']});
  assert.equal(result.runs,1);assert.deepEqual(result.stageHitRate,{'实现':1,'审查':0});
});

test('测试后 HEAD 变化或主仓库未检出目标分支时不就绪',async t=>{
  const f=await fixture(t);
  await writeFile(join(f.tree.path,'base.txt'),'changed\n');await commit(f.tree.path,'变更');
  const original=await git(f.repo,'rev-parse','HEAD');
  const script=`require('node:child_process').execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','--allow-empty','-qm','changed HEAD'])`;
  f.config.projectBindings[0].testCommand=[process.execPath,'-e',script];
  const rt=await f.runtime();
  const check=(args,r=rt)=>r.callTool('codex_worker_control',{action:'worktree_merge_check',repoPath:f.repo,worktreePath:f.tree.path,targetBranch:'main',...args});
  const result=await check({runTests:true});
  assert.equal(result.worktreeClean,true);assert.equal(result.tests.status,'passed');assert.equal(result.ready,false);
  assert.match(result.reasons.join(' '),/HEAD.*变化/);
  assert.equal(await git(f.repo,'rev-parse','HEAD'),original);
  await git(f.repo,'switch','-qc','别的分支');
  const noTests=await f.runtime({config:{...f.config,projectBindings:[{repoPath:f.repo}]}});
  const unchecked=await check({},noTests);
  assert.equal(unchecked.canFastForward,true);assert.equal(unchecked.targetCheckedOut,false);assert.equal(unchecked.ready,false);
  assert.equal(await git(f.repo,'branch','--show-current'),'别的分支');
  const unbound=await f.runtime({config:{...f.config,projectBindings:[]}});
  await assert.rejects(check({},unbound),/绑定/);
});

test('暂存审查的低档备用失败后不自动改派更贵模型',async t=>{
  const f=await fixture(t),attempts=[];
  const codex={run:async (_,args)=>{attempts.push(args.model);return {status:'failed',error:'HTTP 503'};}};
  const rt=await f.runtime({adapters:{codex}}),call=(action,args)=>f.orchestrate(rt,action,args);
  await mkdir(f.config.stateHome,{recursive:true});
  await writeFile(join(f.config.stateHome,'connectivity.json'),JSON.stringify({agents:{codex:{ok:true,checkedAt:Date.now()}}}));
  const fallback=model=>({agent:'codex',model,effort:'',costGuard:'auto'});
  await call('update_workflow',{workflow:{lanes:{builder:{agent:'claude',model:'claude-opus'}},failover:{enabled:true},delivery:{review:{agent:'codex',model:'gpt-6.2-astra',effort:'',
    fallbacks:[fallback('gpt-6.2-mini'),fallback('gpt-6.2-sol')]}}}});
  await writeFile(join(f.tree.path,'base.txt'),'待审查\n');await git(f.tree.path,'add','base.txt');
  const result=await call('review_staged',{repoPath:f.tree.path});
  assert.deepEqual(attempts,['gpt-6.2-astra','gpt-6.2-mini']);
  assert.equal(result.passed,false);assert.equal(result.failover.mode,'ask');
  assert.equal((await call('failover_status',{repoPath:f.repo})).pendingDecisions[0].id,result.failover.approvalId);
});

test('工作台快照、设置和交接卡按项目隔离，恢复继承后继续跟随全局',async t=>{
  const f=await fixture(t),rt=await f.runtime(),call=(action,args)=>f.orchestrate(rt,action,args);
  const ops=consoleOperations(rt),scoped={repoPath:f.repo};
  const {pipeline:global}=await ops.get('state')({});
  await ops.get('update_workflow')({...scoped,workflow:{collabAdvice:{level:0}},trustLevel:'L1',maxReviewRounds:3});
  const scopedState=await ops.get('state')(scoped);
  assert.equal(scopedState.pipeline.trustLevel,'L1');
  assert.equal(scopedState.pipeline.maxReviewRounds,3);
  assert.deepEqual(scopedState.workflowOverride,{collabAdvice:{level:0}});
  assert.equal((await ops.get('state')({repoPath:f.other})).pipeline.trustLevel,global.trustLevel);
  const embedded=await rt.callTool('app_console_state',scoped);
  assert.equal(embedded.pipeline.trustLevel,'L1');
  const schema=consoleTools.find(tool=>tool.name==='app_console_action').inputSchema.properties;
  assert.ok(schema.trustLevel.type.includes('null'));
  assert.ok(schema.maxReviewRounds.type.includes('null'));

  const card={goal:'仅项目可见',decisions_and_rejections:[],anchors:[],blockers:[],next_action:'确认'};
  const {id}=await ops.get('handoff_publish')({...scoped,actor:'测试',card});
  assert.deepEqual((await ops.get('state')(scoped)).handoffCards.map(row=>row.id),[id]);
  assert.equal((await ops.get('state')({})).handoffCards.length,0);
  assert.equal((await rt.callTool('app_console_state',{repoPath:f.other})).handoffCards.length,0);
  await assert.rejects(ops.get('handoff_claim')({repoPath:f.other,cardId:id,actor:'测试'}));
  await ops.get('handoff_claim')({...scoped,cardId:id,actor:'测试'});
  await ops.get('handoff_complete')({...scoped,cardId:id,actor:'测试'});
  assert.equal((await rt.callTool('app_console_state',scoped)).handoffCards[0].status,'completed');

  await rt.callTool('app_console_action',{action:'update_workflow',...scoped,workflow:{},trustLevel:null,maxReviewRounds:null});
  await call('update_workflow',{workflow:{collabAdvice:{level:4}},trustLevel:'L2',maxReviewRounds:2});
  const inherited=await ops.get('state')(scoped);
  assert.equal(inherited.workflow.collabAdvice.level,4);
  assert.equal(inherited.pipeline.trustLevel,'L2');
  assert.equal(inherited.pipeline.maxReviewRounds,2);
  assert.deepEqual(inherited.workflowOverride,{});
});

test('项目覆盖在锁内比较，同一快照的两个窗口只有一个能保存，旧调用仍可保存',async t=>{
  const f=await fixture(t),rt=await f.runtime(),call=(action,args)=>f.orchestrate(rt,action,args);
  const repoPath=f.repo;
  const action=args=>rt.callTool('app_console_action',{action:'update_workflow',repoPath,...args});
  const first=await rt.callTool('app_console_state',{repoPath});
  assert.deepEqual(first.projectOverride,{});
  await call('update_workflow',{repoPath,trustLevel:'L1',maxReviewRounds:3,workflow:{collabAdvice:{level:0}}});
  const {projectOverride}=await rt.callTool('app_console_state',{repoPath});
  assert.deepEqual(projectOverride,{workflow:{collabAdvice:{level:0}},trustLevel:'L1',maxReviewRounds:3});
  const both=await Promise.allSettled([
    action({workflow:{collabAdvice:{level:4}},expectedOverride:projectOverride}),
    call('update_workflow',{repoPath,maxReviewRounds:4,expectedOverride:projectOverride}),
  ]);
  assert.equal(both.filter(r=>r.status==='fulfilled').length,1);
  const conflict=/项目设置已被其他窗口修改，请刷新后再保存/;
  assert.match(both.find(r=>r.status==='rejected').reason.message,conflict);
  const winner=both.find(r=>r.status==='fulfilled').value.projectOverride;
  assert.notDeepEqual(winner,projectOverride);
  await assert.rejects(action({workflow:{},trustLevel:null,maxReviewRounds:null,expectedOverride:projectOverride}),conflict);
  assert.deepEqual((await call('get_pipeline',{repoPath})).projectOverride,winner);
  const reset=await action({workflow:{},trustLevel:null,maxReviewRounds:null,expectedOverride:{...winner}});
  assert.deepEqual(reset.projectOverride,{});
  assert.deepEqual((await rt.callTool('app_console_state',{repoPath})).projectOverride,{});
  const after=await call('update_workflow',{repoPath,trustLevel:'L3'});
  assert.deepEqual(after.projectOverride,{trustLevel:'L3'});
});

test('全局流水线明确拒绝清除覆盖用的空值且不写入',async t=>{
  const f=await fixture(t),rt=await f.runtime(),call=(action,args)=>f.orchestrate(rt,action,args);
  const before=(await call('get_pipeline')).pipeline;
  for(const params of [{trustLevel:null,maxReviewRounds:4},{maxReviewRounds:null,trustLevel:'L3'}]){
    await assert.rejects(call('update_pipeline',params),/null 仅用于清除项目设置覆盖/);
    await assert.rejects(rt.callTool('app_console_action',{action:'update_pipeline',...params}),/null 仅用于清除项目设置覆盖/);
  }
  assert.deepEqual((await call('get_pipeline')).pipeline,before);
});

const handoffCard={goal:'交接',decisions_and_rejections:[],anchors:[],blockers:[],next_action:'确认'};

test('项目视图保留旧全局交接卡并能认领和完成，不列出其他项目卡',async t=>{
  const f=await fixture(t),rt=await f.runtime(),call=(action,args)=>f.orchestrate(rt,action,args);
  const project={repoPath:f.repo},actor='测试';
  const legacy=await call('handoff_publish',{card:handoffCard});
  const own=await call('handoff_publish',{...project,card:handoffCard});
  await call('handoff_publish',{repoPath:f.other,card:handoffCard});
  const {cards}=await call('handoff_list',project);
  assert.deepEqual(cards.map(c=>c.id).sort(),[legacy.id,own.id].sort());
  assert.equal(cards.find(c=>c.id===legacy.id).projectKnown,false);
  assert.notEqual(cards.find(c=>c.id===own.id).projectKnown,false);
  assert.equal((await rt.callTool('app_console_state',project)).handoffCards.find(c=>c.id===legacy.id).projectKnown,false);
  await assert.rejects(call('handoff_claim',{...project,actor,cardId:legacy.id}));
  await call('handoff_claim',{actor,cardId:legacy.id});
  await rt.callTool('app_console_action',{action:'handoff_complete',actor,cardId:legacy.id});
  assert.equal((await call('handoff_list')).cards[0].status,'completed');
});

test('快照中的近期历史先按项目过滤再截取，保留无法归属的旧条目',async t=>{
  const f=await fixture(t),rt=await f.runtime(),tasks=join(f.config.stateHome,'tasks'),runs=join(f.config.stateHome,'runs');
  await mkdir(tasks,{recursive:true});await mkdir(runs,{recursive:true});
  const put=(id,day,meta={})=>writeFile(join(tasks,id+'.json'),JSON.stringify({id,status:'completed',endedAt:`2026-01-0${day}T00:00:00Z`,...meta}));
  const snapshot=()=>rt.callTool('app_console_state',{repoPath:f.repo});
  await put('legacy',1);
  assert.deepEqual((await snapshot()).recentHistory.map(r=>[r.id,r.projectKnown]),[['legacy',false]]);
  await put('same-tree',3,{cwd:f.tree.path});
  for(const day of [5,6,7])await put('other-'+day,day,{repoPath:f.other});
  await writeFile(join(runs,'dispatched.jsonl'),[{type:'dispatch',repoPath:f.repo},{type:'stage',runId:'dispatched',status:'succeeded',at:'2026-01-04T00:00:00Z'}].map(r=>JSON.stringify(r)+'\n').join(''));
  const expected=['dispatched','same-tree','legacy'];
  assert.deepEqual((await snapshot()).recentHistory.map(r=>r.id),expected);
  const web=await consoleOperations(rt).get('state')({repoPath:f.repo});
  assert.deepEqual(web.recentHistory.map(r=>r.id),expected);
  assert.equal(web.recentHistory.at(-1).projectKnown,false);
});

test('快照、活动轮询和交接操作将空白项目路径视为全局，但拒绝其他无效路径',async t=>{
  const f=await fixture(t),rt=await f.runtime(),call=(action,args)=>f.orchestrate(rt,action,args),ops=consoleOperations(rt);
  const actor='测试';
  for(const repoPath of ['', ' \t ']){
    const project={repoPath};
    const {id}=await call('handoff_publish',{...project,card:handoffCard});
    assert.ok((await call('handoff_list',project)).cards.some(c=>c.id===id&&!Object.hasOwn(c,'projectKnown')));
    assert.ok((await rt.callTool('app_console_state',project)).handoffCards.some(c=>c.id===id));
    assert.equal(Object.hasOwn(await ops.get('state')(project),'projectOverride'),false);
    assert.deepEqual((await ops.get('active_jobs_poll')(project)).jobs,[]);
    await call('handoff_claim',{...project,actor,cardId:id});
    await call('handoff_complete',{...project,actor,cardId:id});
  }
  const invalid={repoPath:'不是绝对路径'};
  for(const action of ['state','active_jobs_poll'])await assert.rejects(ops.get(action)(invalid),/项目路径/);
  for(const action of ['handoff_list','handoff_publish','handoff_claim','handoff_complete'])await assert.rejects(call(action,invalid),/项目路径/);
});

test('普通桌面目录可在项目列表选择并单独预览，不放宽 Git 项目写入约束',async t=>{
  const dir=await mkdtempDisposable(join(tmpdir(),'warp-folder-'));
  t.after(()=>rm(dir.path,{recursive:true,force:true,maxRetries:10}));
  const home=dir.path,a=join(home,'甲'),b=join(home,'乙'),file=join(home,'file');
  await Promise.all([mkdir(a),mkdir(b),mkdir(join(home,'.codex')),writeFile(file,'x')]);
  const broken=join(home,'broken');await mkdir(broken);await writeFile(join(broken,'.git'),'invalid');
  await writeFile(join(home,'.codex','.codex-global-state.json'),JSON.stringify({workspaceRoots:[a,b,join(home,'gone'),file,broken]}));
  const rt=await createMcpRuntime({configDir:home,config:{stateHome:home,telemetryHome:home,projectBindings:[{repoPath:a},{repoPath:file}]}});
  const ops=consoleOperations(rt),list=()=>ops.get('project_list')({});
  const rows=(await list()).projects;
  assert.deepEqual(rows.map(p=>p.label).sort(),['甲','乙'].sort());
  const repoPath=rows.find(p=>p.label==='甲').repoPath;
  const options={goal:'隔离预览',conversationId:'folder-check',repoPath,visibility:'background'};
  const {preview}=await ops.get('workflow_run')({...options,runAction:'preview'});
  assert.equal(preview.repoPath,repoPath);
  assert.equal((await list()).projects.every(p=>p.activeRuns===0),true);
  await assert.rejects(rt.callTool('agent_orchestrate',{action:'update_workflow',repoPath,trustLevel:'L1'}));
});
