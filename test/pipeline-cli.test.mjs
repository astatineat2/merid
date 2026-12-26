import test from 'node:test';
import {ChildProcess} from 'node:child_process';
import assert from 'node:assert/strict';
import {existsSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {copyFile,mkdir,mkdtemp,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {PassThrough} from 'node:stream';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createPipeline,main} from '../scripts/pipeline.mjs';
import {installCommitMsgHook} from '../core/git-guard.mjs';
import {worktreeGit as git} from '../core/worktree.mjs';
import {runProjectTests} from '../core/worktree-merge.mjs';
import {startWorkflowRun,getWorkflowRun,updateWorkflowStep,finishWorkflowRun} from '../core/workflow-run.mjs';
import {atomicJson} from '../core/task-store.mjs';

const pass={passed:true,findings:[{severity:'P2',message:'补充示例'}]};
const reject={passed:false,findings:[{severity:'P1',file:'功能.txt',message:'需要修复'},{severity:'P3',message:'补文档'}]};
const feature='feature';
async function fixture(t,{build,verdicts=[pass],testCode,rounds=3,withHook=true,workflow=false}={}){
  const root=await realpath(await mkdtemp(join(tmpdir(),'warp-pipeline-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const repo=join(root,'repo'),configDir=join(root,'config'),stateHome=join(root,'state');
  await Promise.all([mkdir(repo),mkdir(configDir)]);
  await git(repo,['init','-b','main']);
  await git(repo,['config','user.name','流水线测试']);
  await git(repo,['config','user.email','test@example.com']);
  await git(repo,['config','commit.gpgsign','false']);
  await git(repo,['config','core.hooksPath',join(repo,'.git','hooks')]);
  await writeFile(join(repo,'README.md'),'原有内容\n');
  await git(repo,['add','.']);
  await git(repo,['commit','-m','基线']);
  const base=(await git(repo,['rev-parse','HEAD'])).trim();
  if(typeof testCode==='function')testCode=testCode(stateHome);
  const config={stateHome,projectBindings:[{repoPath:repo,...(testCode?{testCommand:[process.execPath,'-e',testCode]}:{})}]};
  await writeFile(join(configDir,'config.json'),JSON.stringify(config));
  await writeFile(join(configDir,'pipeline.json'),JSON.stringify({workflow:{delivery:{review:{trigger:'always'}}}}));
  if(withHook)await installCommitMsgHook(repo,configDir);
  const task=join(root,'task.txt'); await writeFile(task,'交付新功能\n请修改功能文件。\n');
  const calls=[],reviews=[],polls=[];
  const builder={async run(scope,args){
    calls.push(args);
    assert.equal(args.mode,'coding');
    const path=args.worktree.path;
    assert.equal(await git(path,['branch','--show-current']),feature+'\n');
    const override=await build?.(path,args,calls.length);
    if(override)return override;
    if(!build)await writeFile(join(path,'功能.txt'),'实现完成\n');
    return {status:'answered',threadId:'实现会话',answer:'增加功能'};
  }};
  const reviewer={async run(scope,args){
    reviews.push(args);
    const v=verdicts[reviews.length-1]??pass;
    if(v==='等待')return {status:'running',jobId:'审查任务'};
    return {status:'answered',answer:JSON.stringify(v)};
  },async status(scope,id){polls.push(id);await delay(1);return polls.length>1?{status:'answered',answer:JSON.stringify(pass)}:{status:'running',jobId:id};}};
  const options={configDir,adapters:{codex:builder,dsh:reviewer},reviewWaitMs:50};
  const cli=await createPipeline(options);
  const input={repo,branch:feature,task,reviewer:'dsh:测试模型',maxRounds:rounds,trustTests:!!testCode,trailer:['Co-Authored-By: 测试 <bot@example.com>']};
  if(workflow){
    const run=await startWorkflowRun(stateHome,{conversationId:'测试',goal:'测试交付',repoPath:repo});
    Object.assign(input,{runId:run.runId,node:'交付'});
  }
  const start=async overrides=>cli.run((await cli.start({...input,...overrides})).id);
  return {repo,stateHome,configDir,options,cli,input,start,base,calls,reviews,polls};
}

test('实现者实际模型与跨代理主审相同，不发送补丁也不提交',async t=>{
  const fixtureRun=await fixture(t,{build:async path=>{
    await writeFile(join(path,'功能.txt'),'本地改动');
    return {status:'answered',threadId:'实现会话',observedModel:'Shared',answer:'完成'};
  }});
  const result=await fixtureRun.start({reviewer:'dsh:shared'});
  assert.equal(result.status,'blocked');
  assert.match(result.reason,/同一模型/);
  assert.equal(fixtureRun.reviews.length,0);
  assert.deepEqual(result.commits,[]);
});

test('一轮通过后正常提交，留下审查回执并记录测试数',async t=>{
  const f=await fixture(t,{testCode:'console.log(`# tests 2`)',build:async path=>{
    await writeFile(join(path,'.gitignore'),'.scratch/\n');
    await mkdir(join(path,'.scratch')); await writeFile(join(path,'.scratch','私有.txt'),'不得提交');
    await writeFile(join(path,'功能.txt'),'新增功能');
  }});
  const s=await f.start({test:'不存在的测试命令'});
  assert.equal(s.status,'succeeded',s.reason);
  assert.equal(s.round,1);
  assert.equal(s.test.count,2);
  assert.equal(s.review.passed,true);
  assert.equal(s.review.builderAgent,'codex');
  const events=(await readFile(join(f.stateHome,'runs','guard.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(events.some(e=>e.type==='route'&&e.route==='reviewed'&&e.treeHash===s.review.treeHash));
  const message=await git(s.worktree.path,['log','-1','--format=%B']);
  for(const text of ['交付新功能','增加功能','测试数：2','待跟进的建议','补充示例','merge 只做核对并给出快进命令','Co-Authored-By: 测试'])assert.ok(message.includes(text),message);
  assert.equal(await git(s.worktree.path,['ls-files','--','.scratch']),'' );
  assert.equal((await git(f.repo,['rev-parse','HEAD'])).trim(),f.base);
  assert.equal((await f.cli.status(s.id)).id,s.id);
  assert.equal(await f.cli.status().then(rows=>rows.length),1);
});

test('无剩余改动时直接在实现者工作树测试，能使用忽略的依赖',async t=>{
  const f=await fixture(t,{rounds:1,build:async path=>{
    await writeFile(join(path,'.gitignore'),'node_modules/\n');
    await mkdir(join(path,'node_modules'));
    await writeFile(join(path,'node_modules','依赖'),path);
  },testCode:`const fs=require('node:fs'),git=(...args)=>require('node:child_process').execFileSync('git',args,{encoding:'utf8'}).trim();
    if(fs.readFileSync('node_modules/依赖','utf8')!==process.cwd())process.exit(1);
    console.log(git('write-tree'));`});
  await git(f.repo,['config','--unset','core.hooksPath']);
  const s=await f.start();
  assert.equal(s.status,'succeeded',s.reason);
  assert.equal(s.test.stdout.trim(),s.review.treeHash);
});

test('测试命令成功退出但改写已跟踪文件时阻塞，不记录通过也不提交',async t=>{
  const f=await fixture(t,{testCode:`require('node:fs').writeFileSync('README.md','测试生成的内容')`});
  const s=await f.start();
  assert.equal(s.status,'blocked',s.reason);
  assert.equal(s.phase,'test');
  assert.match(s.reason,/未暂存/);
  assert.notEqual(s.test?.status,'passed');
  assert.equal(f.reviews.length,0);
  assert.equal((await git(s.path,['rev-parse','HEAD'])).trim(),f.base);
  assert.equal(await readFile(join(s.path,'README.md'),'utf8'),'测试生成的内容');
});

test('测试命令改写暂存树时阻塞，不交给审查',async t=>{
  const f=await fixture(t,{testCode:`require('node:child_process').execFileSync('git',['restore','--staged','.'])`});
  const s=await f.start();
  assert.equal(s.status,'blocked');
  assert.match(s.reason,/暂存树/);
  assert.equal(f.reviews.length,0);
});

test('子模块配置忽略全部改动时，仍在测试前阻塞未暂存的修改',async t=>{
  const f=await fixture(t,{testCode:home=>`require('node:fs').writeFileSync(${JSON.stringify(join(home,'执行记录'))},'测')`,build:async path=>{
    await git(path,['clone','--local',f.repo,'sub']);
    await writeFile(join(path,'.gitmodules'),'[submodule "sub"]\n path = sub\n url = ./sub\n ignore = all\n');
    await writeFile(join(path,'sub','README.md'),'未暂存的修改');
  }});
  const s=await f.start();
  assert.doesNotMatch(await git(s.path,['status','--porcelain']),/^.[^ \n]/m);
  assert.equal(s.status,'blocked',s.reason);
  assert.match(s.reason,/工作区存在未暂存内容/);
  assert.equal(existsSync(join(f.stateHome,'执行记录')),false);
  assert.equal(f.reviews.length,0);
});

test('未暂存改动和未跟踪文件分别阻塞测试，保留现场，手工暂存后续跑',async t=>{
  const f=await fixture(t,{testCode:home=>`require('node:fs').appendFileSync(${JSON.stringify(join(home,'执行记录'))},'测')`});
  const s=await f.start({trustTests:false});
  assert.equal(s.phase,'test');
  const marker=join(f.stateHome,'执行记录');
  for(const name of ['README.md','未跟踪.txt']){
    await writeFile(join(s.path,name),'用户修改');
    const tree=await git(s.path,['write-tree']);
    const r=await f.cli.resume(s.id,true);
    assert.equal(r.status,'blocked',r.reason);
    assert.equal(r.reason,'工作区存在未暂存内容，测试无法对应暂存树；请暂存或移走后 resume');
    assert.equal(r.round,1);
    assert.equal(existsSync(marker),false);
    assert.equal(f.reviews.length,0);
    assert.equal(await git(s.path,['write-tree']),tree);
    assert.equal(await readFile(join(s.path,name),'utf8'),'用户修改');
    await git(s.path,['add','--',name]);
  }
  const tree=(await git(s.path,['write-tree'])).trim();
  const r=await f.cli.resume(s.id);
  assert.equal(r.status,'succeeded',r.reason);
  assert.equal(r.test.treeHash,tree);
  assert.equal(r.review.treeHash,tree);
  assert.equal(await readFile(marker,'utf8'),'测');
  assert.equal(f.calls.length,1);
});

test('未确认时不运行测试，续跑授权后持久保存并沿用',async t=>{
  const f=await fixture(t,{testCode:home=>`require('node:fs').appendFileSync(${JSON.stringify(join(home,'执行记录'))},'测')`,verdicts:[{invalid:true},reject,pass]});
  const s=await f.start({trustTests:false});
  assert.equal(s.status,'blocked');
  assert.equal(s.phase,'test');
  assert.equal(s.reason,'测试命令会以当前用户权限执行实现者修改过的代码，确认可信后加 --trust-tests 续跑');
  assert.equal((await f.cli.resume(s.id)).reason,s.reason);
  const marker=join(f.stateHome,'执行记录');
  await assert.rejects(readFile(marker),{code:'ENOENT'});
  assert.equal(f.reviews.length,0);
  assert.equal(await main(['resume',s.id,'--trust-tests'],{...f.options,print:()=>{}}),1);
  assert.equal(await readFile(marker,'utf8'),'测');
  const r=await (await createPipeline(f.options)).resume(s.id);
  assert.equal(r.status,'succeeded',r.reason);
  assert.equal(await readFile(marker,'utf8'),'测测');
});

test('测试失败将截尾日志交给同一实现会话，返工后提交',async t=>{
  const f=await fixture(t,{testCode:'if (!require("node:fs").existsSync("ready")) { console.error("失败证据"); process.exit(1) }',build:async(path,args,n)=>{
    await writeFile(join(path,'功能.txt'),'实现');
    if(n===2)await writeFile(join(path,'ready'),'确已修复');
  }});
  const s=await f.start();
  assert.equal(s.status,'succeeded',s.reason);
  assert.equal(s.round,2);
  assert.equal(f.calls[1].threadId,'实现会话');
  assert.match(f.calls[1].prompt,/失败证据/);
  assert.equal(f.reviews.length,1);
});

test('测试进程被信号终止时把信号名交回同一实现会话返工',async t=>{
  // Windows 进程自行终止只产生数值退出码，在进程边界模拟系统返回的信号。
  const emit=ChildProcess.prototype.emit;
  t.mock.method(ChildProcess.prototype,'emit',function(event,...args){
    if(event==='close'&&args[0]===67&&this.spawnargs.includes('-e'))args=[null,'SIGABRT'];
    return emit.call(this,event,...args);
  });
  const f=await fixture(t,{testCode:`if(!require('node:fs').existsSync('修复.txt'))process.exit(67)`,build:async(path,args,n)=>{
    await writeFile(join(path,n===1?'功能.txt':'修复.txt'),'实现');
  }});
  const s=await f.start();
  assert.equal(s.status,'succeeded',s.reason);
  assert.equal(s.round,2);
  assert.equal(f.calls[1].threadId,'实现会话');
  assert.match(f.calls[1].prompt,/信号.*SIGABRT/);
});

test('测试命令无法启动时阻塞并保留原轮次',async t=>{
  const f=await fixture(t);
  await atomicJson(join(f.configDir,'config.json'),{stateHome:f.stateHome,projectBindings:[{repoPath:f.repo,testCommand:[join(f.repo,'不存在的命令')]}]});
  const cli=await createPipeline(f.options);
  const s=await cli.run((await cli.start({...f.input,trustTests:true})).id);
  assert.equal(s.status,'blocked');
  assert.equal(s.phase,'test');
  assert.equal(s.round,1);
  assert.match(s.reason,/无法启动/);
  assert.equal(f.calls.length,1);
});

test('审查的阻断意见触发同一会话返工，低级建议保留在提交说明',async t=>{
  const f=await fixture(t,{verdicts:[reject,pass]});
  const s=await f.start();
  assert.equal(s.status,'succeeded',s.reason);
  assert.equal(s.round,2);
  assert.equal(f.calls[1].threadId,'实现会话');
  assert.match(f.calls[1].prompt,/需要修复/);
  assert.doesNotMatch(f.calls[1].prompt,/补文档/);
  assert.match(await git(s.worktree.path,['log','-1','--format=%B']),/补文档/);
});

test('三轮交付：测试失败、P1 退回、验收通过',async t=>{
  const f=await fixture(t,{
    verdicts:[reject,pass],
    testCode:`const git=(...args)=>require('node:child_process').execFileSync('git',args,{encoding:'utf8'}).trim();
      if(!['测试通过待审查','最终实现'].includes(git('show',':功能.txt'))){
        console.error('首轮功能断言失败');
        process.exit(17);
      }
      console.log(git('write-tree'));
      console.log('# tests 1');`,
    build:async(path,args,n)=>{
      assert.equal((await git(path,['rev-parse','HEAD'])).trim(),f.base);
      await writeFile(join(path,'功能.txt'),['首轮实现','测试通过待审查','最终实现'][n-1]+'\n');
    }
  });
  const s=await f.start();
  assert.equal(s.status,'succeeded',s.reason);
  assert.equal(s.round,3);
  assert.deepEqual(f.calls.map(call=>call.threadId),[undefined,'实现会话','实现会话']);
  assert.match(f.calls[1].prompt,/首轮功能断言失败/);
  assert.match(f.calls[2].prompt,/P1 功能\.txt 需要修复/);
  assert.equal(f.reviews.length,2);
  assert.match(f.reviews[0].prompt,/^\+测试通过待审查$/m);
  assert.match(f.reviews[1].prompt,/^\+最终实现$/m);

  const [head,tree,parent]=(await git(s.path,['show','-s','--format=%H%n%T%n%P','HEAD'])).trim().split(/\r?\n/);
  assert.deepEqual(s.commits,[head]);
  assert.equal(parent,f.base);
  assert.equal(s.test.status,'passed');
  assert.equal(s.test.count,1);
  assert.equal(s.test.stdout.split(/\r?\n/)[0],tree);
  assert.equal(s.test.treeHash,tree);
  assert.equal(s.review.passed,true);
  assert.equal(s.review.treeHash,tree);
  assert.equal(await git(s.path,['show','HEAD:功能.txt']),'最终实现\n');
  const acceptance=await f.cli.merge(s.id);
  assert.equal(acceptance.ready,true,acceptance.reasons.join('\n'));
  assert.equal(acceptance.worktreeHead,head);

  const log=await readFile(s.logPath,'utf8');
  assert.match(log,/第 1 轮，测试[\s\S]*?测试失败，退出码：17[\s\S]*?第 2 轮，测试[\s\S]*?测试通过，测试数：1[\s\S]*?第 2 轮，审查[\s\S]*?审查发现 1 个阻断问题[\s\S]*?第 3 轮，测试[\s\S]*?测试通过，测试数：1[\s\S]*?第 3 轮，审查[\s\S]*?完成只读审查/);
  const events=(await readFile(join(f.stateHome,'runs','guard.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
  const receipts=events.filter(event=>event.type==='review_receipt');
  assert.deepEqual(receipts.map(receipt=>receipt.passed),[false,true]);
  assert.ok(receipts[0].findings.some(finding=>finding.severity==='P1'&&finding.message==='需要修复'));
  assert.notEqual(receipts[0].treeHash,tree);
  assert.equal(receipts[1].treeHash,tree);
  assert.deepEqual(events.filter(event=>event.type==='route'&&event.route==='reviewed').map(event=>event.treeHash),[tree]);
});

test('轮次用尽就阻塞，不提交也不清理现场',async t=>{
  const f=await fixture(t,{rounds:1,verdicts:[reject]});
  const s=await f.start();
  assert.equal(s.status,'blocked');
  assert.match(s.reason,/轮次/);
  assert.equal((await f.cli.resume(s.id)).status,'blocked');
  assert.equal(f.reviews.length,1);
  assert.equal((await git(s.worktree.path,['rev-parse','HEAD'])).trim(),f.base);
  assert.match(await readFile(join(s.worktree.path,'功能.txt'),'utf8'),/实现完成/);
});

test('审查正文超限时阻塞，不消耗轮次或再次派发实现者，手动拆分后重测重审',async t=>{
  const f=await fixture(t,{rounds:1,build:async(path,args,n)=>{
    if(n>1)throw Error('不应再次派发实现者');
    for(const name of ['甲','乙'])await writeFile(join(path,name),name.repeat(10000));
  },testCode:home=>`const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(join(home,'执行记录'))},fs.existsSync('乙')?'全':'甲')`});
  const s=await f.start();
  assert.equal(s.status,'blocked');
  assert.equal(s.phase,'review',s.reason);
  assert.equal(s.reason,'审查正文超过 48KiB，请手动按功能拆分，只暂存第一部分后执行 resume');
  assert.equal(s.round,1);
  assert.equal(f.calls.length,1);
  assert.equal(f.reviews.length,0);
  assert.deepEqual(s.commits,[]);
  await git(s.path,['restore','--staged','--','乙']);
  const tree=(await git(s.path,['write-tree'])).trim();
  const dirty=await f.cli.resume(s.id);
  assert.equal(dirty.status,'blocked');
  assert.match(dirty.reason,/工作区存在未暂存内容/);
  assert.equal(await readFile(join(f.stateHome,'执行记录'),'utf8'),'全');
  renameSync(join(s.path,'乙'),join(f.stateHome,'乙'));
  const r=await f.cli.resume(s.id);
  assert.equal(r.status,'succeeded',r.reason);
  assert.equal(r.round,1);
  assert.equal(r.commits.length,1);
  assert.equal(f.calls.length,1);
  assert.equal(f.reviews.length,1);
  assert.equal(await readFile(join(f.stateHome,'执行记录'),'utf8'),'全甲');
  assert.equal(r.test.treeHash,tree);
  assert.equal(r.review.treeHash,tree);
  assert.equal((await git(r.path,['rev-parse','HEAD^{tree}'])).trim(),tree);
  assert.equal((await f.cli.merge(s.id)).ready,true);
});

test('阻塞后从审查续跑，不重做已经完成的实现和测试',async t=>{
  const f=await fixture(t,{verdicts:[{invalid:true},pass],testCode:'console.log(`# tests 1`)'});
  const s=await f.start();
  assert.equal(s.status,'blocked');
  assert.equal(s.phase,'review');
  const cli=await createPipeline(f.options);
  const view=[];
  assert.equal(await main(['status',s.id],{...f.options,print:text=>view.push(text)}),0);
  assert.match(view.join('\n'),/阻塞/);
  const resumed=await cli.resume(s.id);
  assert.equal(resumed.status,'succeeded',resumed.reason);
  assert.equal(f.calls.length,1);
  assert.deepEqual(resumed.test,s.test);
});

test('跳过测试后新增命令，恢复时先等待授权再测试原暂存树',async t=>{
  const f=await fixture(t,{verdicts:[{invalid:true},pass]});
  const s=await f.start();
  assert.equal(s.phase,'review');
  assert.equal(s.test.status,'skipped');
  const testCommand=[process.execPath,'-e','console.log("# tests 11")'];
  await atomicJson(join(f.configDir,'config.json'),{stateHome:f.stateHome,projectBindings:[{repoPath:f.repo,testCommand}]});
  const blocked=await f.cli.resume(s.id);
  assert.equal(blocked.status,'blocked');
  assert.equal(blocked.phase,'test');
  assert.match(blocked.reason,/--trust-tests/);
  assert.equal(s.test.command,null);
  assert.equal(f.reviews.length,1);
  const r=await f.cli.resume(s.id,true);
  assert.equal(r.status,'succeeded',r.reason);
  assert.equal(r.test.treeHash,s.tree);
  assert.deepEqual(r.test.command,testCommand);
  assert.equal(r.test.count,11);
  assert.equal(f.calls.length,1);
});

test('仅大小写不同的分支可分别排队并使用各自的工作树路径',async t=>{
  const f=await fixture(t);
  const upper=await f.cli.start({...f.input,branch:'feature/A'});
  const lower=await f.cli.start({...f.input,branch:'feature/a'});
  assert.notEqual(upper.path,lower.path);
});

test('同一分支拒绝并发排队或运行',async t=>{
  const f=await fixture(t);
  const first=await f.cli.start(f.input);
  await assert.rejects(f.cli.start(f.input),/同一分支/);
  assert.equal((await f.cli.run(first.id)).status,'succeeded');
});

test('新运行复用干净工作树后，旧运行即使基线未变也不能恢复',async t=>{
  const f=await fixture(t,{build:async(path,args,n)=>{
    if(n===2)await writeFile(join(path,'新任务.txt'),'保留现场');
    return {status:'failed',error:'实现中断'};
  }});
  const old=await f.start();
  await git(old.path,['switch','-c','other']);
  assert.equal((await f.start()).status,'blocked');
  assert.ok(!(await f.cli.status(old.id)).supersededBy);
  await git(old.path,['switch',feature]);
  const current=await f.start();
  assert.equal(old.path,current.path);
  assert.equal(current.status,'blocked');
  const r=await (await createPipeline(f.options)).resume(old.id);
  assert.equal(r.status,'blocked');
  assert.match(r.reason,/归属|取代|已由其他运行/);
  assert.equal(f.calls.length,2);
  assert.equal(await readFile(join(current.path,'新任务.txt'),'utf8'),'保留现场');
});

test('合并核对失败只报原因，通过只打印固定提交的快进命令，所有分支和工作区不变',async t=>{
  const f=await fixture(t,{testCode:'process.exit(0)'});
  const s=await f.start();
  assert.equal(s.status,'succeeded',s.reason);
  const refs=()=>git(f.repo,['for-each-ref','--format=%(refname) %(objectname)','refs/heads/']);
  const before=await refs(),lines=[];
  const check=()=>main(['merge',s.id,'--target','main'],{...f.options,print:x=>lines.push(x)});
  const local=join(f.repo,'未跟踪.txt');
  await writeFile(local,'现场');
  assert.equal(await check(),1);
  assert.match(lines.join(),/不干净/);
  assert.doesNotMatch(lines.join(),/--ff-only/);
  assert.equal(await readFile(local,'utf8'),'现场');
  assert.equal(await refs(),before);
  await rm(local);
  lines.length=0;
  assert.equal(await check(),0,lines.join());
  assert.equal(await refs(),before);
  assert.equal((await git(f.repo,['rev-parse','HEAD'])).trim(),f.base);
  assert.equal(await git(f.repo,['status','--porcelain']),'');
  assert.equal(existsSync(join(f.repo,'功能.txt')),false);
  assert.match(lines[0],/核对通过.*main.*自行执行/);
  assert.equal(lines.at(-1),`git -C "${s.repo}" merge --ff-only ${s.commits.at(-1)}`);
});

test('合并只核对交付提交和已通过的树，不重跑测试也不接受测试授权参数',async t=>{
  const f=await fixture(t,{testCode:home=>`require('node:fs').appendFileSync(${JSON.stringify(join(home,'执行记录'))},'测')`});
  const s=await f.start();
  const marker=join(f.stateHome,'执行记录'),lines=[],options={...f.options,print:text=>lines.push(text)};
  const file=join(f.stateHome,'pipeline-runs',s.id+'.json');
  for(const key of ['test','review']){
    await atomicJson(file,{...s,[key]:{...s[key],treeHash:'0'.repeat(40)}});
    assert.equal(await main(['merge',s.id],options),1);
    assert.match(lines.at(-1),/树/);
  }
  await atomicJson(file,{...s,test:{...s.test,commandHash:null}});
  await assert.rejects(f.cli.merge(s.id),/测试/);
  await atomicJson(file,{...s,commits:[f.base,...s.commits]});
  await assert.rejects(f.cli.merge(s.id),/交付提交/);
  await atomicJson(file,{...s,commits:[f.base]});
  assert.equal(await main(['merge',s.id],options),1);
  assert.match(lines.at(-1),/交付提交/);
  assert.equal(await readFile(marker,'utf8'),'测');
  await atomicJson(file,s);
  assert.equal(await main(['merge',s.id,'--trust-tests'],options),1);
  assert.match(lines.at(-1),/参数无效/);
  assert.equal((await git(f.repo,['rev-parse','HEAD'])).trim(),f.base);
  assert.equal(await main(['merge',s.id],options),0,lines.join());
  assert.equal(await readFile(marker,'utf8'),'测');
  assert.equal((await git(f.repo,['rev-parse','HEAD'])).trim(),f.base);
});

test('未安装钩子时不派发模型也不提交',async t=>{
  const f=await fixture(t,{withHook:false});
  const s=await f.start();
  assert.equal(s.status,'blocked');
  assert.match(s.reason,/钩子/);
  assert.equal(f.calls.length,0);
});

test('即使相对钩子目录指向树外，也在创建分支和检出前阻塞',async t=>{
  const f=await fixture(t);
  await git(f.repo,['config','core.hooksPath','../repo/.git/hooks']);
  const s=await f.start();
  assert.equal(s.status,'blocked');
  assert.equal(s.reason,'不支持相对路径的 core.hooksPath，请改为绝对路径或取消设置');
  assert.equal(existsSync(s.path),false);
  assert.equal(await git(f.repo,['branch','--list',feature]),'');
  assert.equal(f.calls.length,0);
});

test('暂存前拒绝可信钩子目录中指回工作树的非提交钩子和其他条目',async t=>{
  const dirType=process.platform==='win32'?'junction':'dir';
  const f=await fixture(t,{build:async path=>{
    await writeFile(join(path,'功能.txt'),'待暂存');
    await symlink(path,join(f.repo,'.git','hooks','reference-transaction'),dirType);
  }});
  let s=await f.start();
  for(const name of ['reference-transaction','post-index-change','其他目录']){
    const hook=join(f.repo,'.git','hooks',name);
    if(name!=='reference-transaction'){
      await symlink(s.path,hook,dirType);
      s=await f.cli.resume(s.id);
    }
    assert.equal(s.status,'blocked',s.reason);
    assert.equal(s.phase,'stage',s.reason);
    assert.match(s.reason,new RegExp(name+'.*实现者工作树'));
    assert.equal(await git(s.path,['diff','--cached','--name-only']),'');
    assert.equal(await readFile(join(s.path,'功能.txt'),'utf8'),'待暂存');
    assert.equal(f.reviews.length,0);
    await rm(hook);
  }
  assert.equal((await f.cli.resume(s.id)).status,'succeeded');
  assert.equal(f.calls.length,1);
});

test('沿钩子目录链接递归检查，暂存前拦截嵌套目录中指回工作树的链接',async t=>{
  const type=process.platform==='win32'?'junction':'dir';
  const f=await fixture(t,{build:async path=>{
    await writeFile(join(path,'功能.txt'),'待暂存');
    const tools=join(f.stateHome,'工具');
    await mkdir(join(tools,'子目录'),{recursive:true});
    await symlink(tools,join(f.repo,'.git','hooks','共用工具'),type);
    await symlink(path,join(tools,'子目录','内部脚本'),type);
  }});
  const s=await f.start();
  assert.equal(s.status,'blocked',s.reason);
  assert.equal(s.phase,'stage');
  assert.match(s.reason,/内部脚本.*实现者工作树.*拒绝提交/);
  assert.equal(await git(s.path,['diff','--cached','--name-only']),'');
});

test('钩子目录超过八层或累计超过两千个条目时阻塞',async t=>{
  const f=await fixture(t),hooks=join(f.repo,'.git','hooks');
  const deep=join(hooks,...Array(9).fill('层'));
  await mkdir(deep,{recursive:true});
  const s=await f.start();
  assert.equal(s.status,'blocked',s.reason);
  assert.match(s.reason,/钩子.*8 层/);
  await rm(deep,{recursive:true});
  for(const group of ['甲','乙']){
    const dir=join(hooks,group);
    await mkdir(dir);
    for(let n=0;n<1000;n+=50)
      await Promise.all(Array.from({length:50},(_,i)=>writeFile(join(dir,String(n+i)),'')));
  }
  const r=await f.cli.resume(s.id);
  assert.equal(r.status,'blocked',r.reason);
  assert.match(r.reason,/钩子.*2000/);
  assert.equal(f.calls.length,0);
});

test('审查续跑写入索引前拒绝工作树内的相对和绝对钩子路径及指回该目录的链接，不执行钩子也不提交',async t=>{
  const f=await fixture(t,{verdicts:[{invalid:true},pass],build:async path=>{
    const dir=join(path,'.githooks');
    await mkdir(dir);
    await copyFile(join(f.repo,'.git','hooks','commit-msg'),join(dir,'commit-msg'));
    await writeFile(join(dir,'pre-commit'),'#!/bin/sh\necho ran > hook-ran\n',{mode:0o755});
  }});
  const s=await f.start();
  assert.equal(s.phase,'review',s.reason);
  const alias=join(f.stateHome,'钩子链接');
  await symlink(join(s.path,'.githooks'),alias,process.platform==='win32'?'junction':'dir');
  for(const dir of ['./.githooks',join(s.path,'.githooks'),alias]){
    await git(s.path,['config','core.hooksPath',dir]);
    const r=await f.cli.resume(s.id);
    assert.equal(existsSync(join(s.path,'hook-ran')),false);
    assert.equal(r.status,'blocked');
    assert.equal(r.phase,'review');
    assert.match(r.reason,dir==='./.githooks'?/不支持相对路径的 core.hooksPath/:/钩子目录位于实现者工作树内.*拒绝提交.*可信钩子目录/);
    assert.deepEqual(r.commits,[]);
    assert.equal((await git(s.path,['rev-parse','HEAD'])).trim(),f.base);
  }
  const trusted=join(f.stateHome,'可信钩子');
  await mkdir(trusted);
  await copyFile(join(f.repo,'.git','hooks','commit-msg'),join(trusted,'commit-msg'));
  await git(s.path,['config','core.hooksPath',trusted]);
  const r=await f.cli.resume(s.id);
  assert.equal(r.status,'succeeded',r.reason);
  assert.equal(r.commits.length,1);
  assert.equal(f.reviews.length,2);
  assert.equal(existsSync(join(s.path,'hook-ran')),false);
  assert.match(await readFile(join(f.stateHome,'runs','guard.jsonl'),'utf8'),/"route":"reviewed"/);
});

test('可信目录中的提交钩子文件链接指回实现者工作树时阻塞，不执行脚本也不提交',t=>checkLinkedHooks(t,'file'));
if(process.platform==='win32')test('四个提交钩子路径逐一检查，拒绝指回实现者工作树的目录联接',t=>checkLinkedHooks(t,'junction'));
async function checkLinkedHooks(t,type){
  const f=await fixture(t,{build:async path=>{
    await writeFile(join(path,'脚本.sh'),'#!/bin/sh\necho ran > hook-ran\n',{mode:0o755});
  }});
  const dir=join(f.repo,'.git','hooks');
  const guard=join(dir,'pre-commit');
  await writeFile(guard,'#!/bin/sh\nexit 1\n',{mode:0o755});
  const s=await f.start();
  assert.equal(s.phase,'commit',s.reason);
  await rm(guard);
  for(const name of ['pre-commit','prepare-commit-msg','post-commit','commit-msg']){
    const hook=join(dir,name);
    if(name==='commit-msg')await rm(hook);
    try{await symlink(type==='file'?join(s.path,'脚本.sh'):s.path,hook,type)}
    catch(e){
      if(type==='file'&&process.platform==='win32'&&['EPERM','EACCES','ENOTSUP'].includes(e.code))return t.skip('Windows 无法创建文件符号链接，错误码 '+e.code);
      throw e;
    }
    const r=await f.cli.resume(s.id);
    assert.equal(existsSync(join(s.path,'hook-ran')),false,name);
    assert.equal(r.status,'blocked',name);
    assert.equal(r.phase,'commit');
    assert.match(r.reason,new RegExp(name+'.*实现者工作树.*拒绝提交'));
    assert.deepEqual(r.commits,[]);
    assert.equal((await git(s.path,['rev-parse','HEAD'])).trim(),f.base);
    await rm(hook);
  }
}

test('可信的提交说明钩子追加工单号后仍能确认提交',async t=>{
  const f=await fixture(t);
  await writeFile(join(f.repo,'.git','hooks','prepare-commit-msg'),'#!/bin/sh\necho "工单号 123" >> "$1"\n',{mode:0o755});
  const s=await f.start();
  assert.equal(s.status,'succeeded',s.reason);
  assert.match(await git(s.path,['cat-file','-p','HEAD']),/工单号 123/);
  assert.equal(s.commits.length,1);
});

test('开启日志签名显示后，提交核对和中断续跑均不读取日志',async t=>{
  const f=await fixture(t),spawn=ChildProcess.prototype.spawn;
  await git(f.repo,['config','log.showSignature','true']);
  let logs=0;
  t.mock.method(ChildProcess.prototype,'spawn',function(options){
    if(options.args.includes('log'))logs++;
    return spawn.call(this,options);
  });
  const s=await f.start();
  assert.equal(s.status,'succeeded',s.reason);
  await atomicJson(join(f.stateHome,'pipeline-runs',s.id+'.json'),{
    ...s,phase:'committing',status:'running',pid:null,commits:[]
  });
  const r=await f.cli.resume(s.id);
  assert.equal(r.status,'succeeded',r.reason);
  assert.deepEqual(r.commits,s.commits);
  assert.equal(logs,0);
});

test('提交意图已保存但基线未动时续跑重新核验并只提交一次',async t=>{
  const f=await fixture(t),hook=join(f.repo,'.git','hooks','pre-commit');
  await writeFile(hook,'#!/bin/sh\nexit 1\n',{mode:0o755});
  const s=await f.start();
  assert.equal(s.phase,'commit',s.reason);
  await rm(hook);
  await atomicJson(join(f.stateHome,'pipeline-runs',s.id+'.json'),{...s,phase:'committing'});
  const r=await f.cli.resume(s.id);
  assert.equal(r.status,'succeeded',r.reason);
  assert.equal((await git(s.path,['rev-list','--count',`${f.base}..HEAD`])).trim(),'1');
  assert.equal(f.reviews.length,1);
});

test('原提交钩子拒绝且基线未变，修好钩子后续跑只提交一次',async t=>{
  const f=await fixture(t,{withHook:false});
  const hook=join(f.repo,'.git','hooks','commit-msg');
  await writeFile(hook,'#!/bin/sh\nexit 1\n',{mode:0o755});
  await installCommitMsgHook(f.repo,f.configDir);
  const s=await f.start();
  assert.equal(s.status,'blocked');
  assert.equal(s.phase,'commit');
  assert.equal((await git(s.path,['rev-parse','HEAD'])).trim(),f.base);
  assert.equal((await git(s.path,['write-tree'])).trim(),s.review.treeHash);
  await writeFile(hook+'.pre-warp','#!/bin/sh\nexit 0\n');
  const r=await (await createPipeline(f.options)).resume(s.id);
  assert.equal(r.status,'succeeded',r.reason);
  assert.equal((await git(s.path,['rev-list','--count',`${f.base}..HEAD`])).trim(),'1');
  assert.equal(f.reviews.length,1);
});

test('选项缺值和非法编号使用中文提示',async t=>{
  const configDir=await mkdtemp(join(tmpdir(),'warp-cli-'));
  t.after(()=>rm(configDir,{recursive:true,force:true}));
  await atomicJson(join(configDir,'config.json'),{stateHome:join(configDir,'state')});
  const lines=[];
  for(const args of [['start','--repo'],['status','../x']]){
    assert.equal(await main(args,{configDir,print:line=>lines.push(line)}),1);
  }
  assert.match(lines[0],/命令行参数无效/);
  assert.match(lines[1],/运行编号无效/);
});

test('动态步骤写入项目看板，未配置测试时明确报告且拒绝合并',async t=>{
  const f=await fixture(t,{workflow:true});
  const s=await f.start();
  assert.equal(s.status,'succeeded',s.reason);
  const run=await getWorkflowRun(f.stateHome,f.input.runId);
  const steps=run.steps.filter(x=>x.dynamic&&x.parentNodeId==='交付');
  assert.ok(steps.length>=4);
  assert.equal(steps.find(x=>x.nodeId===s.id+':delivery').status,'degraded');
  assert.ok(steps.filter(x=>x.nodeId!==s.id+':delivery').every(x=>x.status==='succeeded'));
  assert.match(await git(s.worktree.path,['log','-1','--format=%B']),/未运行测试/);
  await assert.rejects(f.cli.merge(s.id),/跳过测试/);
  assert.equal((await git(f.repo,['rev-parse','HEAD'])).trim(),f.base);
});

test('连续接管同一任务仅在新交付核验后解除旧阻塞',async t=>{
  const f=await fixture(t,{workflow:true,testCode:'process.exit(0)',build:async(path,args,n)=>{
    if(n<3)return {status:'failed',error:'实现中断'};
    await writeFile(join(path,'新任务.txt'),'完整实现');
  }});
  const {runId}=f.input;
  for(const nodeId of (await getWorkflowRun(f.stateHome,runId)).requiredNodeIds)
    await updateWorkflowStep(f.stateHome,{runId,nodeId,status:'succeeded'});
  const a=await f.start(),b=await f.start();
  assert.equal(a.status,'blocked');assert.equal(b.status,'blocked');
  await assert.rejects(finishWorkflowRun(f.stateHome,{runId}),/尚未完成/);
  const c=await f.start();assert.equal(c.status,'succeeded',c.reason);
  assert.equal((await f.cli.resume(a.id)).supersededBy,b.id);
  const end=await finishWorkflowRun(f.stateHome,{runId});assert.equal(end.status,'succeeded');
  for(const old of [a,b]){
    const delivery=end.steps.find(x=>x.nodeId===old.id+':delivery');
    assert.equal(delivery.status,'failed');assert.equal(delivery.supersededBy,c.id+':delivery');
  }
  assert.equal(f.calls.length,3);
});

test('交付回执写入后中断，续跑核实同一提交且不重复提交',async t=>{
  const f=await fixture(t,{workflow:true,testCode:'process.exit(0)'});
  const s=await f.start();assert.equal(s.status,'succeeded',s.reason);
  const file=join(f.stateHome,'pipeline-runs',s.id+'.json');
  const snapshot={...s,step:s.step-1,phase:'remaining',status:'running',pid:null};
  await atomicJson(file,snapshot);
  const r=await f.cli.resume(s.id);assert.equal(r.status,'succeeded',r.reason);
  assert.deepEqual(r.commits,s.commits);assert.equal(f.calls.length,1);assert.equal(f.reviews.length,1);
  assert.equal((await git(s.path,['rev-list','--count',f.base+'..HEAD'])).trim(),'1');
  await atomicJson(file,snapshot);
  await git(s.path,['commit','--allow-empty','--no-verify','-m','后续提交']);
  const changed=await f.cli.resume(s.id);assert.equal(changed.status,'blocked');
  assert.match(changed.reason,/工作树基线发生变化/);
});

test('看板仅剩一个位置时保留交付结果，明细转入日志',async t=>{
  const f=await fixture(t,{workflow:true,testCode:'console.log("# tests 1")',verdicts:[reject,pass]});
  const {runId}=f.input;
  const initial=await getWorkflowRun(f.stateHome,runId);
  for(const id of initial.requiredNodeIds)await updateWorkflowStep(f.stateHome,{runId,nodeId:id,status:'succeeded'});
  for(let i=initial.steps.length;i<59;i++)await updateWorkflowStep(f.stateHome,{runId,nodeId:'old:'+i,dynamic:true,status:'succeeded'});
  const s=await f.start();assert.equal(s.status,'succeeded',s.reason);assert.equal(s.round,2);
  const end=await finishWorkflowRun(f.stateHome,{runId});assert.equal(end.status,'succeeded');
  assert.equal(end.steps.length,60);assert.equal(end.steps.at(-1).summary,s.commits[0]);
  assert.match(await readFile(s.logPath,'utf8'),/看板明细已满/);
});

test('看板按原轮次标记测试和审查返工失败，下一轮实现单独记录',async t=>{
  const f=await fixture(t,{workflow:true,verdicts:[reject,pass],
    testCode:'require("node:fs").readFileSync("就绪.txt")',build:async(path,args,n)=>{
      await writeFile(join(path,'功能.txt'),'第'+n+'版');
      if(n===2)await writeFile(join(path,'就绪.txt'),'完成');
    }});
  const s=await f.start();
  assert.equal(s.status,'succeeded',s.reason);
  const {steps}=await getWorkflowRun(f.stateHome,f.input.runId);
  const rows=steps.filter(x=>x.dynamic&&x.parentNodeId==='交付');
  assert.deepEqual(rows.filter(x=>x.status==='failed').map(x=>x.title),['测试（第 1 轮）','审查（第 2 轮）']);
  assert.ok(rows.some(x=>x.title==='实现（第 3 轮）'&&x.status==='succeeded'));
  for(const failed of rows.filter(x=>x.status==='failed')){
    const accepted=rows.find(x=>x.nodeId===failed.supersededBy);
    assert.equal(accepted?.status,'succeeded');assert.equal(accepted.pipelineId,s.id);
  }
});

test('提交结果无法核实时保留现场，恢复不得重提',async t=>{
  const f=await fixture(t);
  const s=await f.start();
  assert.equal(s.status,'succeeded',s.reason);
  const head=s.commits[0];
  await atomicJson(join(f.stateHome,'pipeline-runs',s.id+'.json'),{
    ...s,phase:'committing',status:'running',pid:null,commits:[],review:{...s.review,treeHash:(await git(f.repo,['rev-parse','HEAD^{tree}'])).trim()}
  });
  const result=await f.cli.resume(s.id);
  assert.equal(result.status,'blocked');
  assert.match(result.reason,/提交/);
  assert.equal((await git(s.worktree.path,['rev-parse','HEAD'])).trim(),head);
  await atomicJson(join(f.stateHome,'pipeline-runs',s.id+'.json'),{
    ...s,phase:'committing',status:'running',pid:null,commits:[]
  });
  const recovered=await f.cli.resume(s.id);
  assert.equal(recovered.status,'succeeded',recovered.reason);
  assert.deepEqual(recovered.commits,[head]);
  assert.equal(f.reviews.length,1);
});

async function until(fn){for(let n=0;n<500;n++){const value=await fn();if(value)return value;await delay(30);}throw Error('等待阶段达成超时');}

test('主动取消后迟迟未确认测试进程退出，保留取消状态和提示',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let child,closing;
  t.mock.method(ChildProcess.prototype,'spawn',function(){
    child=this;
    this.stdout=new PassThrough();
    this.stderr=new PassThrough();
  });
  const controller=new AbortController();
  const result=runProjectTests(tmpdir(),{command:[process.execPath],timeoutMs:60000},p=>{closing=p},{signal:controller.signal});
  controller.abort();
  t.mock.timers.tick(3501);
  const r=await result;
  child.emit('close',null,'SIGTERM');
  await closing;
  assert.equal(r.status,'cancelled');
  assert.match(r.message,/测试进程未确认退出/);
});

test('停止运行会终止测试子进程并保留续跑检查点',async t=>{
  const f=await fixture(t,{testCode:home=>`require("node:fs").writeFileSync(${JSON.stringify(join(home,'test.pid'))}, String(process.pid));setInterval(()=>{},1000)`});
  const {id}=await f.cli.start(f.input);
  const running=f.cli.run(id);
  const pid=await until(()=>readFile(join(f.stateHome,'test.pid'),'utf8').catch(()=>null));
  await f.cli.stop(id);
  const s=await running;
  assert.equal(s.status,'blocked');
  assert.match(s.reason,/停止/);
  assert.equal(s.phase,'test');
  assert.throws(()=>process.kill(Number(pid),0),{code:'ESRCH'});
});

test('后台进程在写入状态前退出时报告日志路径和两路输出并解除排队',async t=>{
  const f=await fixture(t,{withHook:false}),lines=[];
  const spawn=ChildProcess.prototype.spawn;
  t.mock.method(ChildProcess.prototype,'spawn',function(options){
    if(options.args.includes('worker'))options.args=[process.execPath,'-e',
      'console.log("后台输出");console.error("启动诊断");process.exitCode=17'];
    return spawn.call(this,options);
  });
  const code=await main(['start','--repo',f.repo,'--task',f.input.task,'--branch',feature,'--detach'],
    {configDir:f.configDir,print:line=>lines.push(line)});
  assert.equal(code,1);
  const s=await f.cli.status(lines[0].split(' ')[1]);
  assert.equal(s.status,'blocked');
  assert.match(s.reason,/提前退出.*17/);
  assert.ok(lines.at(-1).includes(s.logPath));
  for(const text of ['后台输出','启动诊断']){
    assert.ok(lines.at(-1).includes(text));
    assert.ok((await readFile(s.logPath,'utf8')).includes(text));
  }
});

test('后台状态已离开排队时仍优先报告阻塞或非零退出，并显示日志末尾',async t=>{
  const f=await fixture(t,{withHook:false}),spawn=ChildProcess.prototype.spawn;
  let exit=0;
  t.mock.method(ChildProcess.prototype,'spawn',function(options){
    if(options.args.includes('worker')){
      const file=join(f.stateHome,'pipeline-runs',options.args.at(-1)+'.json');
      const s=JSON.parse(readFileSync(file,'utf8'));
      // Publish both signals before the first status read. Replacing a file
      // during an in-flight read races the Windows file handle close.
      s.status=exit?'succeeded':'blocked';
      s.reason=exit?null:'准备阶段阻塞';
      writeFileSync(file,JSON.stringify(s));
      writeFileSync(s.logPath,'后台诊断');
      this.exitCode=exit;
      this.unref=()=>{};
      process.nextTick(()=>{this.emit('spawn');this.emit('exit',exit,null);});
      return 0;
    }
    return spawn.call(this,options);
  });
  for(exit of [0,17]){
    const lines=[];
    const code=await main(['start','--repo',f.repo,'--task',f.input.task,'--branch',feature+exit,'--detach'],
      {configDir:f.configDir,print:x=>lines.push(x)});
    const s=await f.cli.status(lines[0].split(' ')[1]);
    assert.equal(code,1,lines.join());
    assert.match(lines.join(),exit?/提前退出.*17/:/准备阶段阻塞/);
    assert.ok(lines.join().includes(s.logPath));
    assert.match(lines.join(),/日志末尾.*后台诊断/);
  }
});

test('后台启动返回编号并等待状态写入，缺少钩子时独立记录阻塞原因与日志',async t=>{
  const f=await fixture(t,{withHook:false});
  const lines=[];
  assert.equal(await main(['start','--repo',f.repo,'--task',f.input.task,'--branch',feature,'--detach'],
    {configDir:f.configDir,print:line=>lines.push(line)}),0);
  const id=lines[0].split(' ')[1];
  assert.notEqual((await f.cli.status(id)).status,'queued');
  const s=await until(async()=>{
    const r=await f.cli.status(id);
    return r.status==='blocked'&&r;
  });
  assert.match(s.reason,/钩子/);
  assert.match(await readFile(s.logPath,'utf8'),/准备工作树/);
});

test('命令行测试在工作树运行，指定标题和多个署名均保留，看板失败只记日志',async t=>{
  const f=await fixture(t);
  const lines=[];
  const code=await main(['start','--repo',f.repo,'--task',f.input.task,'--branch',feature,
    '--trust-tests','--test','node -e "console.log(\'# tests 7\')"','--title','自定标题','--reviewer','dsh:测试模型',
    '--trailer','Co-Authored-By: 甲 <a@example.com>','--trailer','Co-Authored-By: 乙 <b@example.com>',
    '--run-id','missing','--node','build'],{...f.options,print:line=>lines.push(line)});
  assert.equal(code,0,lines.join('\n'));
  const [s]=await f.cli.status();
  assert.equal(s.test.count,7);
  assert.match(await git(s.path,['log','-1','--format=%B']),/^自定标题[\s\S]+甲 <a@example.com>\nCo-Authored-By: 乙/);
  assert.match(await readFile(s.logPath,'utf8'),/看板更新失败/);
});

test('实现者失败后恢复，旧会话不可用时以任务和返工前情重新派发',async t=>{
  const f=await fixture(t,{verdicts:[reject,pass],build:async(path,args,n)=>{
    if(n===1)await writeFile(join(path,'功能.txt'),'初版');
    if(n===2)return {status:'failed',error:'未完成'};
    if(n===3)throw Error('Thread not owned by this scope/workspace');
    if(n===4)await writeFile(join(path,'功能.txt'),'修订');
  }});
  const s=await f.start();
  assert.equal(s.status,'blocked');
  assert.equal(s.phase,'build');
  const r=await (await createPipeline(f.options)).resume(s.id);
  assert.equal(r.status,'succeeded',r.reason);
  assert.equal(f.calls[2].threadId,'实现会话');
  assert.equal(f.calls[3].threadId,undefined);
  assert.match(f.calls[3].prompt,/增加功能[\s\S]+需要修复/);
});

test('停止实现会取消当前任务，同一运行拒绝并发恢复',async t=>{
  const f=await fixture(t);
  const started=Promise.withResolvers(),finished=Promise.withResolvers();
  f.options.adapters.codex={
    async run(scope,args){started.resolve(args.jobId);return {jobId:args.jobId,status:'running'};},
    async status(){return finished.promise;},
    async cancel(scope,id){finished.resolve({status:'cancelled'});assert.equal(id,await started.promise);}
  };
  const s=await f.cli.start(f.input);
  const running=f.cli.run(s.id);
  await started.promise;
  await assert.rejects(f.cli.resume(s.id),/运行|锁/);
  await f.cli.stop(s.id);
  assert.match((await running).reason,/停止/);
});

test('实现请求发出后回执丢失，续跑查询原编号且只提交一次',async t=>{
  let request,lookups=0;
  const f=await fixture(t,{testCode:'process.exit(0)',build:async(path,args,n)=>{
    assert.equal(n,1);request=args.jobId;
    await writeFile(join(path,'实现.txt'),'已实现');
    throw Error('lost after submission');
  }});
  const initial=await f.start();assert.equal(initial.status,'blocked');
  f.options.adapters.codex.status=async(scope,id)=>{
    assert.equal(scope,initial.id);assert.equal(id,request);lookups++;
    return {jobId:id,status:'answered',threadId:'原会话',answer:'恢复原结果'};
  };
  const recovered=await (await createPipeline(f.options)).resume(initial.id);
  assert.equal(recovered.status,'succeeded',recovered.reason);
  assert.equal(recovered.threadId,'原会话');assert.equal(f.calls.length,1);assert.equal(lookups,1);
  assert.equal(recovered.commits.length,1);
});

test('没有可查的实现回执时重复恢复仍保持阻塞',async t=>{
  const f=await fixture(t,{build:async()=>({status:'unknownSubmission',threadId:'不明会话'})});
  const initial=await f.start();assert.equal(initial.status,'blocked');
  for(let i=0;i<2;i++){
    const recovered=await (await createPipeline(f.options)).resume(initial.id);
    assert.equal(recovered.status,'blocked');assert.match(recovered.reason,/未确认/);
    assert.equal(f.calls.length,1);assert.equal(recovered.commits.length,0);
  }
});

test('测试已落盘而阶段尚未推进时，恢复复用同一命令和暂存树的通过证据',async t=>{
  const f=await fixture(t,{verdicts:[{invalid:true},pass],testCode:home=>
    `require('node:fs').appendFileSync(${JSON.stringify(join(home,'test.count'))},'x')`});
  const s=await f.start();assert.equal(s.phase,'review');assert.equal(s.test.status,'passed');
  const file=join(f.stateHome,'pipeline-runs',s.id+'.json');
  await atomicJson(file,{...s,phase:'test',step:s.step-1,status:'running',pid:null,review:null});
  const r=await (await createPipeline(f.options)).resume(s.id);
  assert.equal(r.status,'succeeded',r.reason);assert.equal(f.calls.length,1);
  assert.equal(await readFile(join(f.stateHome,'test.count'),'utf8'),'x');
});

test('停止实现后进程重启不自动恢复，也不创建新请求',async t=>{
  const f=await fixture(t);
  const s=await f.cli.start(f.input);
  await f.cli.stop(s.id);
  const other=await createPipeline(f.options);
  await assert.rejects(other.run(s.id),/未排队/);
  assert.equal((await other.status(s.id)).status,'blocked');
  assert.equal(f.calls.length,0);
});

test('人工停止后即使取消已确认也保持原任务，显式恢复不会换请求重发',async t=>{
  const f=await fixture(t);
  const pending=Promise.withResolvers(),started=Promise.withResolvers(),cancelled=Promise.withResolvers();
  const sent=[];
  f.options.adapters.codex={
    async run(scope,args){
      sent.push(args.jobId);started.resolve();
      return {jobId:args.jobId,threadId:'原会话',status:'running'};
    },
    async status(){return pending.promise;},
    async cancel(scope,id){pending.resolve({jobId:id,status:'cancelled',threadId:'原会话'});cancelled.resolve();}
  };
  const s=await f.cli.start(f.input),running=f.cli.run(s.id);
  await started.promise;await f.cli.stop(s.id);
  const stopped=await running;
  await cancelled.promise;
  assert.equal(stopped.status,'blocked');
  assert.equal(stopped.manualStop,true);
  const cli=await createPipeline(f.options);
  await assert.rejects(cli.run(s.id),/未排队/);
  const next=await cli.resume(s.id);
  assert.equal(next.status,'blocked');
  assert.match(next.reason,/人工停止/);
  assert.equal(next.dispatch.ref.requestId,sent[0]);
  assert.equal(sent.length,1);
});

test('管理进程复用真实 worker，启动结果和停止后的记录可查',async t=>{
  const f=await fixture(t,{withHook:false});
  const cfg=join(f.configDir,'config.json');
  await atomicJson(cfg,{...JSON.parse(await readFile(cfg,'utf8')),pipelineManager:{idleMs:250}});
  const output=[],options={configDir:f.configDir,print:x=>output.push(x)};
  const args=['start','--repo',f.repo,'--task',f.input.task,'--branch',feature,'--managed'];
  assert.equal(await main([...args,'--detach'],options),1);assert.match(output.pop(),/不可同时/);
  const code=await main(args,options);
  const id=output[0].split(' ')[1];
  const snapshot=async()=>{
    let state;assert.equal(await main(['manager-status'],{...options,print:x=>{state=JSON.parse(x);}}),0);
    return state;
  };
  const state=await until(async()=>{
    const r=await snapshot();return r.tasks.some(row=>row.id===id&&row.status==='blocked')&&!r.owner&&r;
  });
  assert.equal(state.tasks.length,1);assert.match(state.tasks[0].reason,/钩子/);
  const worker=await f.cli.status(id);assert.equal(worker.status,'blocked');
  assert.match(await readFile(worker.logPath,'utf8'),/准备工作树/);
  assert.ok(code===0||code===1&&output.some(line=>line.includes('阻塞')),output.join());
});


function controlledClock(){
  let now=Date.now(),id=0;
  const timers=new Map();
  return {
    now:()=>now,
    setTimeout(fn,ms){timers.set(++id,{fn,at:now+ms});return id;},
    clearTimeout(timer){timers.delete(timer);},
    advance(ms){
      now+=ms;
      for(const [timer,{fn,at}] of timers)if(at<=now){timers.delete(timer);fn();}
    }
  };
}

test('排队超时阻塞迟到的工作进程，显式续跑同一记录',async t=>{
  const f=await fixture(t);
  const file=join(f.configDir,'config.json');
  await atomicJson(file,{...JSON.parse(await readFile(file,'utf8')),pipelineTimeouts:{queueMs:15}});
  const clock=controlledClock();
  const cli=await createPipeline({...f.options,clock});
  const queued=await cli.start(f.input);
  clock.advance(15);
  assert.equal((await cli.status(queued.id)).timeout.category,'queue');
  const blocked=await cli.run(queued.id);
  assert.equal(blocked.status,'blocked');
  assert.equal(blocked.timeout.id,queued.id);
  assert.match(blocked.reason,/排队超时.*等待工作进程领取/);
  assert.equal(f.calls.length,0);
  const resumed=await cli.resume(queued.id);
  assert.equal(resumed.status,'succeeded',resumed.reason);
  assert.equal(resumed.timeout,undefined);
  assert.equal(f.calls.length,1);
  await assert.rejects(createPipeline({...f.options,timeouts:{runMs:0}}),/pipelineTimeouts.runMs/);
});

test('实现状态查询永久挂起时按运行超时暂停，迟到成功不推进，仅在恢复时查询旧编号',async t=>{
  const f=await fixture(t,{workflow:true});
  const clock=controlledClock(),polled=Promise.withResolvers(),late=Promise.withResolvers();
  const sent=[];
  f.options.adapters.codex={
    async run(scope,{jobId,worktree}){
      sent.push(jobId);
      await writeFile(join(worktree.path,'实现.txt'),'实现');
      return {jobId,threadId:'原会话',status:'running'};
    },
    async status(scope,jobId){polled.resolve(jobId);return late.promise;},
    cancel(){assert.fail('运行超时不应取消代理任务');}
  };
  const options={...f.options,clock,timeouts:{runMs:500}};
  const cli=await createPipeline(options);
  const queued=await cli.start(f.input),running=cli.run(queued.id);
  const jobId=await polled.promise;
  clock.advance(500);
  const blocked=await running;
  assert.equal(blocked.status,'blocked');
  assert.equal(blocked.phase,'build');
  assert.equal(blocked.round,1);
  assert.equal(blocked.dispatch.ref.requestId,jobId);
  assert.equal(blocked.timeout.category,'run');
  assert.equal(blocked.timeout.jobId,jobId);
  const answer={jobId,threadId:'原会话',status:'answered',answer:'原任务完成'};
  late.resolve(answer);
  await delay(10);
  assert.equal((await cli.status(queued.id)).phase,'build');
  assert.equal((await cli.status(queued.id)).commits.length,0);
  const board=await getWorkflowRun(f.stateHome,f.input.runId,{projectKey:blocked.key});
  assert.equal(board.steps.find(step=>step.nodeId===queued.id+':delivery').status,'blocked');
  const lookups=[];
  f.options.adapters.codex.status=async(_,id)=>{lookups.push(id);return answer;};
  const resumed=await (await createPipeline(options)).resume(queued.id);
  assert.equal(resumed.status,'succeeded',resumed.reason);
  assert.deepEqual(sent,[jobId]);
  assert.deepEqual(lookups,[jobId]);
});

test('实现首次派发连接超时保留请求号，恢复查询原请求而不重发',async t=>{
  const f=await fixture(t);
  const clock=controlledClock(),submitted=Promise.withResolvers(),late=Promise.withResolvers();
  let sent=0,cancelled=0;
  f.options.adapters.codex={
    async run(_,args){sent++;submitted.resolve(args.jobId);return late.promise;},
    async status(){throw Error('Unknown job');},
    cancel(){cancelled++;}
  };
  const cli=await createPipeline({...f.options,clock,timeouts:{connectionMs:20}});
  const queued=await cli.start(f.input),running=cli.run(queued.id);
  const jobId=await submitted.promise;
  clock.advance(20);
  const blocked=await running;
  assert.equal(blocked.timeout.category,'connection');
  assert.equal(blocked.timeout.jobId,jobId);
  assert.match(blocked.reason,/连接超时.*等待实现派发回执/);
  late.resolve({jobId,threadId:'原会话',status:'answered',answer:'过期回执'});
  assert.equal((await cli.resume(queued.id)).status,'blocked');
  assert.equal(sent,1);
  assert.equal(cancelled,0);
});

test('审查查询无回执时保持轮次，重建 CLI 后仅按原编号查询',async t=>{
  const f=await fixture(t);
  const clock=controlledClock(),polling=Promise.withResolvers(),late=Promise.withResolvers();
  const ids=[];
  f.options.adapters.dsh={
    async run(_,args){ids.push(args.jobId);return {jobId:args.jobId,status:'running'};},
    async status(_,id){polling.resolve(id);return late.promise;}
  };
  const options={...f.options,clock,reviewWaitMs:25};
  const cli=await createPipeline(options);
  const queued=await cli.start(f.input),running=cli.run(queued.id);
  const jobId=await polling.promise;
  clock.advance(25);
  const blocked=await running;
  assert.equal(blocked.status,'blocked');
  assert.equal(blocked.phase,'review');
  assert.equal(blocked.round,1);
  assert.equal(blocked.reviewAttempts,1);
  assert.equal(blocked.timeout.category,'review_wait');
  assert.equal(blocked.review.pendingReview.jobId,jobId);
  assert.equal(blocked.reviewDispatch.jobId,jobId);
  const answered={jobId,status:'answered',answer:JSON.stringify(pass)};
  late.resolve(answered);
  await delay(10);
  assert.equal((await cli.status(queued.id)).review.passed,false);
  const lookups=[];
  f.options.adapters.dsh={...f.options.adapters.dsh,async status(_,id){lookups.push(id);return answered;}};
  const resumed=await (await createPipeline(options)).resume(queued.id);
  assert.equal(resumed.status,'succeeded',resumed.reason);
  assert.equal(resumed.round,1);
  assert.equal(resumed.reviewAttempts,2);
  assert.deepEqual(ids,[jobId]);
  assert.deepEqual(lookups,[jobId]);
  assert.equal(f.calls.length,1);
});

test('3.2 未知审查回执缺少任务号时，进程重建后保留确认凭据并暂停',async t=>{
  const f=await fixture(t,{verdicts:[{invalid:true}]});
  const blocked=await f.start();
  assert.equal(blocked.phase,'review');
  const approvalId='原人工确认编号';
  await atomicJson(join(f.stateHome,'pipeline-runs',blocked.id+'.json'),{
    ...blocked,review:{...blocked.review,pendingReview:{approvalId,canPoll:false}}
  });
  f.options.adapters.dsh={run:assert.fail,status:assert.fail};
  const resumed=await (await createPipeline(f.options)).resume(blocked.id);
  assert.equal(resumed.status,'blocked');
  assert.equal(resumed.review.pendingReview.approvalId,approvalId);
  assert.equal(resumed.review.pendingReview.canPoll,false);
  assert.equal(resumed.round,1);
  assert.equal(resumed.commits.length,0);
});

test('人工停止期间审查成功迟到，既不提交也不消费旧回执',async t=>{
  const f=await fixture(t);
  const polled=Promise.withResolvers(),late=Promise.withResolvers(),cancel=Promise.withResolvers();
  f.options.adapters.dsh={
    async run(_,args){return {jobId:args.jobId,status:'running'};},
    async status(_,id){polled.resolve(id);return late.promise;},
    async cancel(_,id){cancel.resolve(id);return new Promise(()=>{});}
  };
  const cli=await createPipeline(f.options),queued=await cli.start(f.input);
  const running=cli.run(queued.id),jobId=await polled.promise;
  await cli.stop(queued.id);
  late.resolve({jobId,status:'answered',answer:JSON.stringify(pass)});
  const blocked=await running;
  assert.equal(await cancel.promise,jobId);
  assert.equal(blocked.manualStop,true);
  assert.equal(blocked.phase,'review');
  assert.equal(blocked.review?.passed,undefined);
  assert.equal(blocked.commits.length,0);
  assert.equal((await (await createPipeline(f.options)).resume(queued.id)).status,'blocked');
});


test('运行超时仍等本地提交退出并保留锁，恢复只核对原提交', {timeout:30000}, async t=>{
  const f=await fixture(t);
  const clock=controlledClock(),hooks=join(f.repo,'.git','hooks');
  await writeFile(join(hooks,'prepare-commit-msg'),[
    '#!/bin/sh',
    'dir=$(dirname "$0")',
    'touch "$dir/p34-entered"',
    'for i in $(seq 1 200); do',
    '  if test -f "$dir/p34-release"; then exit 0; fi',
    '  sleep 0.05',
    'done',
    'exit 1',
    ''
  ].join('\n'),{mode:0o700});
  const cli=await createPipeline({...f.options,clock,timeouts:{runMs:500}});
  const queued=await cli.start(f.input),running=cli.run(queued.id);
  const entered=join(hooks,'p34-entered');
  for(;;){
    try{await readFile(entered);break;}
    catch(e){if(e.code!=='ENOENT')throw e;}
    if(await Promise.race([running.then(()=>true),delay(25,false)]))assert.fail('尚未进入提交钩子便退出');
  }
  clock.advance(500);
  try{
    await assert.rejects(cli.resume(queued.id),/运行锁/);
    assert.equal((await cli.status(queued.id)).status,'running');
  }finally{await writeFile(join(hooks,'p34-release'),'');}
  const blocked=await running;
  assert.equal(blocked.timeout.category,'run');
  assert.equal(blocked.phase,'committing');
  const head=(await git(blocked.path,['rev-parse','HEAD'])).trim();
  assert.notEqual(head,f.base);
  const resumed=await cli.resume(queued.id);
  assert.equal(resumed.status,'succeeded',resumed.reason);
  assert.deepEqual(resumed.commits,[head]);
});
