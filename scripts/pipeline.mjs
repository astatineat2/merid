import {spawn} from 'node:child_process';
import {randomUUID,createHash} from 'node:crypto';
import {access,appendFile,constants,open,opendir,readFile,readdir,realpath,stat} from 'node:fs/promises';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {localConfig,resolveConfigDir,stateHome} from '../adapters/adapter-contract.mjs';
import {AppServerAdapter} from '../adapters/codex-app-server/index.mjs';
import {DshAdapter} from '../adapters/dsh-headless.mjs';
import {ClaudeAdapter} from '../adapters/claude-cli.mjs';
import {loadPipeline} from '../hosts/mcp-server.mjs';
import {canonicalRepoKey,readExecutionRoute} from '../core/execution-route.mjs';
import {getGitHookStatus,inspectStagedDiff} from '../core/git-guard.mjs';
import {projectKey,projectPipeline,localPath} from '../core/project-settings.mjs';
import {redact,redactData} from '../core/redactor.mjs';
import {RunLedger} from '../core/run-ledger.mjs';
import {reviewStaged,REVIEW_TOO_LARGE,REVIEW_WAITING} from '../core/staged-review.mjs';
import {PipelineTimeout,connectionTimedOut,pipelineClock,positiveTimeout,timeoutDefaults,waitForTransport} from '../core/pipeline-timeouts.mjs';
import {atomicJson,readJson,safeId,withLock} from '../core/task-store.mjs';
import {isProcessAlive} from '../core/worker-guard.mjs';
import {normalizeWorkflow,validateAssignment} from '../core/workflow-engine.mjs';
import {backendAssignment} from '../core/effort.mjs';
import {DispatchJournal} from '../core/dispatch-journal.mjs';
import {getWorkflowRun,updateWorkflowStep} from '../core/workflow-run.mjs';
import {resolveWorkspaceLayout,ensureSafeDir} from '../core/workspace-layout.mjs';
import {createWorktree,registered,worktreeGit} from '../core/worktree.mjs';
import {checkWorktreeMerge,projectTestConfig,runProjectTests} from '../core/worktree-merge.mjs';

const labels={prepare:'准备工作树',build:'实现',test:'测试',stage:'暂存',review:'审查',commit:'准备提交',committing:'核对提交',remaining:'检查剩余改动',done:'完成'};
const states={queued:'排队中',running:'运行中',blocked:'阻塞',succeeded:'已完成'};
const git=async(path,...args)=>(await worktreeGit(path,args)).trimEnd();
const requireOk=(ok,msg)=>{if(!ok)throw Error(msg)};
const hash=text=>createHash('sha256').update(text).digest('hex');
const sameBranch=(a,b)=>a.key===b.key&&a.branch===b.branch;
const files=['--','.',':(exclude,glob)**/.scratch/**'];
const stopped='已请求停止，保留现场';
function errorText(e){
  if(e.code?.toString().startsWith('ERR_PARSE_ARGS'))return '命令行参数无效，请检查选项名称和值';
  if(e.message==='Invalid file identifier')return '运行编号无效';
  if(/^Lock busy:|^Task still running;/.test(e.message))return '运行锁已被占用，请稍后重试';
  if(e.code==='ENOENT')return '找不到文件或目录：'+redact(e.path);
  if(e.cmd)return 'Git 操作失败：'+redact(e.message.split(e.cmd).at(-1).trim()||'退出码 '+e.code);
  return redact(e.message);
}
const log=(s,text)=>appendFile(s.logPath,new Date().toISOString()+' '+redact(text)+'\n',{mode:0o600});
function assignment(value,lane){
  if(!value)return validateAssignment(lane);
  const [agent,...model]=value.split(':');
  return validateAssignment({agent,model:model.join(':'),effort:agent===lane.agent&&model.join(':')===lane.model?lane.effort:''});
}
function testConfig(config,repo,test){
  const binding=config.projectBindings?.find(b=>localPath(b.repoPath)&&canonicalRepoKey(b.repoPath)===canonicalRepoKey(repo));
  const tc=projectTestConfig(binding??{});
  if(tc||!test)return tc;
  return process.platform==='win32'
    ?{command:[process.env.ComSpec||'cmd.exe','/d','/s','/c','"'+test+'"'],windowsVerbatimArguments:true,timeoutMs:120000}
    :{command:['/bin/sh','-c',test],timeoutMs:120000};
}
// 展示脱敏后的命令，复用时比较原始参数，未配置用空值与旧记录区分。
const commandHash=tc=>tc?hash(JSON.stringify([tc.command,!!tc.windowsVerbatimArguments])):null;
function commitMessage(s){
  const {title,summary,review,round,suggestions,trailer}=s;
  const message=[title,'实现摘要：'+summary,s.test.message+'\n审查者：'+review.agent+' / '+review.model+'，第 '+round+' 轮',
    '待跟进的建议：\n'+([...new Set(suggestions)].join('\n')||'无'),
    'merge 只做核对并给出快进命令，需手动执行。',trailer.join('\n')].filter(Boolean).join('\n\n');
  requireOk(!/^\s*(?:Review-Waived|Route-Changed):/im.test(message),'提交说明包含禁止的豁免行');
  return message;
}
async function checkHook(path,root=path){
  // 实现者可写整个工作树，目录本身和链接目标都必须在树外。
  const outside=dir=>{
    const rel=relative(root,dir);
    return isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep);
  };
  const unsafe='钩子目录位于实现者工作树内，可能被实现者修改，拒绝提交；请改用仓库外或 .git 内的可信钩子目录';
  const configured=await git(path,'config','--get','core.hooksPath').catch(e=>{if(e.code!==1)throw e});
  requireOk(configured===undefined||isAbsolute(configured),'不支持相对路径的 core.hooksPath，请改为绝对路径或取消设置');
  const dir=resolve(path,(await worktreeGit(path,['rev-parse','--git-path','hooks'])).replace(/\r?\n$/,''));
  requireOk(outside(dir),unsafe);
  const actual=await realpath(dir).catch(e=>{if(e.code==='ENOENT')throw Error('未安装经纬提交钩子');throw e});
  requireOk(outside(actual),unsafe);
  let count=0;
  async function scan(folder,depth){
    requireOk(depth<=8,'钩子目录深度超过 8 层，拒绝提交');
    for await(const {name} of await opendir(folder)){
      requireOk(++count<=2000,'钩子目录累计超过 2000 个条目，拒绝提交');
      const target=await realpath(join(folder,name)).catch(()=>{throw Error(`无法核实钩子目录条目 ${name} 的真实路径，拒绝提交`)});
      requireOk(outside(target),`钩子目录条目 ${name} 指向实现者工作树内，拒绝提交，请改用可信钩子`);
      if((await stat(target)).isDirectory())await scan(target,depth+1);
    }
  }
  await scan(actual,0);
  const hook=await getGitHookStatus(path);
  requireOk(hook.status!=='not_installed','未安装经纬提交钩子');
  requireOk(!relative(dir,hook.hooksDir),'生效的钩子目录与提交钩子检查结果不一致，拒绝提交');
  await access(hook.hookPath,constants.X_OK);
}
const baseline=s=>s.commits.at(-1)??s.worktree.base;
async function verifyTree(s){
  const {record}=await registered(s.worktree),path=record.path;
  requireOk(path===s.path&&record.repo===s.repo&&record.base===s.worktree.base&&
    !record.pooled&&!record.handedOffToDesktop&&record.branch===s.branch&&
    await git(path,'symbolic-ref','HEAD')==='refs/heads/'+s.branch,'工作树归属或分支发生变化');
  if(s.phase!=='committing'){
    requireOk(await git(path,'rev-parse','HEAD')===baseline(s),'工作树基线发生变化，已停止');
    // 实现、测试或暂停期间钩子可能变化，进入各阶段和续跑读写索引前重新核对。
    await checkHook(path);
  }
}

// 仅构造本次运行所需的适配器，不启动宿主或执行宿主启动清理。
function agents(config,ledger,s,injected,signal,checkStop,clock,connectionMs){
  const opts={config:{...config,archiveEnabled:false,codexChannelA:{...config.codexChannelA,
    worktreeDir:dirname(dirname(s.path)),groupDir:s.path}},ledger};
  const codex=injected.codex??new AppServerAdapter({...opts,routeForRepo:repoPath=>readExecutionRoute(stateHome(config),{repoPath})});
  const all={codex,dsh:injected.dsh??new DshAdapter(opts),claude:injected.claude??new ClaudeAdapter(opts)};
  const close=()=>{if(!injected.codex)void codex.connection?.then(conn=>conn.close()).catch(()=>{})};
  let current;
  const cancel=async()=>{try{await current?.agent.cancel?.(s.id,current.jobId);}catch{}};
  signal.addEventListener('abort',()=>{
    if(signal.reason.message===stopped)void cancel();
  },{once:true});
  const connectionError=(jobId,operation,cause)=>new PipelineTimeout('connection',{
    id:s.id,phase:s.phase,jobId,limitMs:cause?undefined:connectionMs,operation,recovery:'请核对原任务'});
  const checked=async(call,jobId,operation)=>{
    try{
      const r=await call();
      if(r?.status!=='answered'&&connectionTimedOut(r))throw connectionError(jobId,operation,r);
      return r;
    }catch(e){
      signal.throwIfAborted();
      if(!e?.timeout&&connectionTimedOut(e))throw connectionError(jobId,operation,e);
      throw e;
    }
  };
  const wrap=agent=>({
    async run(scope,args){
      await checkStop();
      const jobId=args.jobId??randomUUID(),operation=s.phase==='review'?'等待审查派发回执':'等待实现派发回执';
      current={agent,jobId};
      const r=await checked(()=>waitForTransport(
        transportSignal=>agent.run(scope,{...args,jobId,syncWaitSec:0,signal:transportSignal}),
        {clock,signal,deadline:clock.now()+connectionMs,timeout:()=>connectionError(jobId,operation)}
      ),jobId,operation);
      await checkStop();
      return r;
    },
    ...(typeof agent.status==='function'?{async status(scope,jobId,opts){
      signal.throwIfAborted();
      current={agent,jobId};
      return checked(()=>agent.status(scope,jobId,opts),jobId,'查询原任务状态');
    }}:{})
  });
  return {close,adapters:Object.fromEntries(Object.entries(all).map(([k,a])=>[k,wrap(a)]))};
}
async function build(s,agent,save,journal,signal,checkStop){
  const prompt=[s.task,'只在当前工作树实现，禁止提交、合并、联网或修改配置。完成后用中文简述改动。',
    s.summary&&'前次实现摘要：'+s.summary,s.feedback].filter(Boolean).join('\n\n');
  const args={prompt,mode:'coding',slot:'builder',repo:s.repo,worktree:s.worktree,project:'pipeline',keepOpen:true,
    title:s.title,model:s.builder.model,effort:s.builder.effort,threadId:s.threadId};
  const version=hash(JSON.stringify([baseline(s),s.round,s.step,s.builder,prompt]));
  for(;;){
    if(!s.dispatch||s.dispatch.step!==s.step){
      s.dispatch={step:s.step,ref:{projectKey:s.key,taskId:s.id,agent:'codex',role:'builder',
        requestId:randomUUID(),version,threadId:s.threadId??null}};
      await save();
    }
    const {ref}=s.dispatch;
    requireOk(ref.projectKey===s.key&&ref.taskId===s.id&&ref.version===version&&ref.agent==='codex'&&
      ref.role==='builder'&&ref.threadId===(s.threadId??null),'实现请求与当前任务版本或会话不匹配');
    let notOwned=false;
    const result=await journal.execute(ref,randomUUID(),{
      async submit(jobId){
        try{return await agent.run(s.id,{...args,jobId,threadId:ref.threadId??undefined});}
        catch(e){
          // Only this explicit pre-dispatch rejection proves no turn was sent.
          if(!ref.threadId||e.message!=='Thread not owned by this scope/workspace')throw e;
          notOwned=true;return {status:'failed',jobId,threadId:ref.threadId,error:e.message};
        }
      },
      async lookup(jobId){
        try{
          const receipt=await waitForTransport(()=>agent.status(s.id,jobId,{waitSec:30}),{signal});
          await checkStop();
          return receipt;
        }catch(e){
          if(e?.timeout||signal.aborted)throw e;
          throw Error('原任务结果未确认，已保留请求编号：'+errorText(e));
        }
      }
    });
    if(result.status==='stopped'&&result.cancelConfirmed)
      throw Error('原实现任务已确认取消，已保留请求编号');
    if(result.status==='failed'){
      delete s.dispatch;
      if(notOwned){delete s.threadId;continue;}
      throw Error('实现者未完成任务：'+result.summary);
    }
    s.dispatch.answer={threadId:result.threadId,summary:result.summary};
    if(result.observedModel)s.builder.observedModel=result.observedModel;
    else delete s.builder.observedModel;
    requireOk(s.dispatch.answer.summary,'实现者未给出摘要');
    return;
  }
}
const dirtyWorkspace='工作区存在未暂存内容，测试无法对应暂存树；请暂存或移走后 resume';
// 短格式第二列表示工作区改动，未跟踪文件显示为两个问号。
const unstaged=async path=>/^.[^ \n]/m.test(await git(path,'--no-optional-locks','status','--porcelain','--untracked-files=normal','--ignore-submodules=none'));
async function stagedTree({path,reviewer}){
  requireOk(!await git(path,'diff','--cached','--name-only','--',':(glob)**/.scratch/**'),'暂存区含有 .scratch 文件');
  const d=await inspectStagedDiff(path,reviewer);
  if(!d.totalFiles)requireOk(!await unstaged(path),dirtyWorkspace);
  requireOk(!d.isMerge&&d.totalFiles,'没有可提交的独立改动或正在合并');
  return d.treeHash;
}
async function tests(s,tc,signal){
  if(!tc)return {status:'skipped',message:'未运行测试'};
  requireOk(s.trustTests===true,'测试命令会以当前用户权限执行实现者修改过的代码，确认可信后加 --trust-tests 续跑');
  const {path,tree}=s;
  requireOk(!await unstaged(path)&&await git(path,'write-tree')===tree,dirtyWorkspace);
  let closing;
  // 测试会以当前用户权限执行实现者修改过的代码。
  const r=redactData(await runProjectTests(path,tc,p=>{closing=p},{signal}));
  await closing;
  await verifyTree(s);
  requireOk(await git(path,'write-tree')===tree,'测试前后暂存树发生变化，已停止');
  requireOk(!await unstaged(path),'测试后工作区存在未暂存改动或未跟踪文件，请核对后 resume');
  const output=r.stdout+'\n'+r.stderr;
  const count=output.match(/(?:^|\n)(?:#|ℹ)?\s*tests\s+(\d+)/m)?.[1];
  if(count)r.count=Number(count);
  if(r.status==='failed'&&r.exitCode==null&&!r.signal)r.message='测试命令无法启动：'+r.message;
  r.message??=r.status==='passed'?'测试通过，测试数：'+(count??'未知'):
    r.status==='timed_out'?'测试超时':r.status==='cancelled'?'测试已停止':
    r.signal?'测试失败':'测试失败，退出码：'+r.exitCode;
  if(r.signal)r.message+='，终止信号：'+r.signal;
  return r;
}
export async function createPipeline({configDir=resolveConfigDir(),
  adapters={},timeouts={},reviewWaitMs,clock=pipelineClock}={}){
  const config=await localConfig(join(configDir,'config.json')),home=stateHome(config),ledger=new RunLedger(home);
  const configured={...timeoutDefaults,...config.pipelineTimeouts,...timeouts};
  if(reviewWaitMs!==undefined)configured.reviewWaitMs=reviewWaitMs;
  for(const name of ['queueMs','runMs','connectionMs','reviewWaitMs'])
    if(name!=='reviewWaitMs'||Object.hasOwn(configured,name))positiveTimeout(configured[name],'pipelineTimeouts.'+name);
  const dir=join(home,'pipeline-runs'),file=id=>join(dir,safeId(id)+'.json');
  const locked=fn=>withLock(join(dir,'index.lock'),fn);
  const save=s=>atomicJson(file(s.id),s);
  async function read(id){
    const s=await readJson(file(id));
    requireOk(s&&s.id===id,'找不到运行记录');
    return s;
  }
  async function expiredQueue(s){
    if(s.status!=='queued')return s;
    const limitMs=s.queueMs??configured.queueMs;
    const queuedAt=s.queuedAt??(await stat(file(s.id))).mtimeMs;
    if(clock.now()-queuedAt<limitMs)return s;
    const e=new PipelineTimeout('queue',{id:s.id,phase:s.phase,limitMs,operation:'等待工作进程领取',
      recovery:'使用 resume 恢复原运行'});
    return {...s,status:'blocked',reason:e.message,timeout:e.timeout,pid:null};
  }
  async function status(id){
    if(id){
      const s=await read(id);
      if(s.status==='running'&&!isProcessAlive(s.pid))return {...s,status:'blocked',reason:'运行进程已中断，可用 resume 恢复'};
      return expiredQueue(s);
    }
    const names=await readdir(dir).catch(e=>{if(e.code==='ENOENT')return [];throw e});
    return Promise.all(names.filter(n=>n.endsWith('.json')).map(n=>status(n.slice(0,-5))));
  }
  async function reserve(s){
    const busy=(await status()).find(r=>r.id!==s.id&&sameBranch(r,s)&&
      ['queued','running'].includes(r.status));
    requireOk(!busy,'同一分支已有运行 '+busy?.id);
    await save(s);
    return s;
  }
  async function start({repo,branch,task,base='main',builder,reviewer,maxRounds=3,test,trustTests=false,title,trailer=[],runId,node,managedConfig}){
    requireOk(repo&&branch&&task,'需要 --repo、--branch 和 --task');
    requireOk(localPath(resolve(repo))&&localPath(resolve(task)),'请使用本地路径');
    repo=await realpath(repo);
    const key=await projectKey(repo,{strictGit:true});
    const main=(await git(repo,'worktree','list','--porcelain','-z')).split('\0')[0].slice(9);
    requireOk(await realpath(main)===repo,'请指定主工作树根目录');
    for(const ref of [base,branch]){
      requireOk(!ref.startsWith('-')&&!ref.startsWith('refs/')&&ref!=='HEAD','分支名无效');
      await git(repo,'check-ref-format','refs/heads/'+ref).catch(()=>{throw Error('分支名无效：'+ref)});
    }
    maxRounds=Number(maxRounds);
    requireOk(Number.isSafeInteger(maxRounds)&&maxRounds>0,'轮次必须是正整数');
    requireOk(Boolean(runId)===Boolean(node),'看板参数 --run-id 和 --node 须同时提供');
    task=redact(await readFile(task,'utf8')).trim();
    title=redact(title??task.split(/\r?\n/)[0]).trim();
    requireOk(task&&title&&!/[\r\n\0]/.test(title),'请提供任务正文与单行标题');
    requireOk(trailer.every(t=>/^Co-Authored-By:[ \t]*\S[^\r\n\0]*$/i.test(t)),'仅接受单行 Co-Authored-By 署名');
    const {pipeline}=await projectPipeline(configDir,await loadPipeline(configDir),key);
    const w=normalizeWorkflow(pipeline.workflow),review=w.delivery.review;
    const id=randomUUID(),layout=resolveWorkspaceLayout({repoPath:repo,config});
    const path=join(layout.codexSlotsDir,'pipeline',hash(branch).slice(0,16));
    return locked(()=>reserve({id,repo,key,branch,base,path,root:layout.workspaceRoot,task,title,trailer,runId,node,managedConfig,
      builder:assignment(builder,backendAssignment(w.lanes.builder,w.nodes.backend)),reviewer:{...review,...assignment(reviewer,review)},
      testCommand:test,trustTests,maxRounds,round:1,reviewAttempts:0,commits:[],suggestions:[],status:'queued',phase:'prepare',
      queuedAt:clock.now(),queueMs:configured.queueMs,logPath:join(dir,id+'.log')}));
  }
  async function prepare(s){
    requireOk(s.builder.agent==='codex','实现岗位须使用支持工作树沙箱的 Codex');
    requireOk(['codex','claude','dsh'].includes(s.reviewer.agent),'未配置支持的独立审查代理');
    await ensureSafeDir(s.root,dirname(s.path));
    if(s.worktree)await verifyTree(s);
    else{
      const existing=await registered({repo:s.repo,path:s.path}).catch(e=>{if(e.code!=='ENOENT')throw e});
      let wt=existing?.record;
      if(wt){
        requireOk(wt.branch===s.branch&&!wt.pooled&&!wt.handedOffToDesktop&&
          !await git(wt.path,'--no-optional-locks','status','--porcelain','--ignored','--untracked-files=all')&&await git(wt.path,'rev-parse','HEAD')===wt.base&&
          await git(s.repo,'rev-parse','refs/heads/'+s.base)===wt.base,'原工作树已有进度或基线不同，请核对对应运行');
      }else{
        await checkHook(s.repo,s.path);
        wt=await createWorktree({repo:s.repo,path:s.path,branch:s.branch,ref:'refs/heads/'+s.base});
      }
      // 只有成功取得工作树才转移归属。分支或工作区不干净时仍允许原运行续跑。
      await locked(async()=>{
        await verifyTree({...s,worktree:wt,path:wt.path});
        s.worktree=wt;
        s.path=wt.path;
        for(const old of await status()){
          if(old.status==='blocked'&&!old.supersededBy&&sameBranch(old,s)&&!relative(old.path,s.path))
            await save({...old,supersededBy:s.id,reason:'工作树已由其他运行接管，不能恢复：'+s.id});
        }
        await save(s);
      });
    }
    testConfig(config,s.repo,s.testCommand);
  }
  // Follow ownership recorded by prepare, including a crash between successive
  // saves. No transfer across projects, tasks, modules or base revisions.
  async function predecessors(s){
    const records=await status(),ids=new Set([s.id]);
    for(let previous=0;previous!==ids.size;){
      previous=ids.size;
      for(const old of records)if(ids.has(old.supersededBy)&&old.status==='blocked'&&
        old.runId===s.runId&&old.node===s.node&&old.task===s.task&&sameBranch(old,s)&&
        old.base===s.base&&(!old.worktree||old.worktree.base===s.worktree.base)&&!relative(old.path,s.path))
        ids.add(old.id);
    }
    ids.delete(s.id);return [...ids];
  }
  function verified(s){
    return s.commits.length===1&&s.test?.status==='passed'&&s.review?.passed===true&&
      s.test.treeHash===s.tree&&s.review.treeHash===s.tree;
  }
  async function delivered(s){
    if(!s.runId||!s.boardLinked||s.phase!=='remaining')return false;
    const run=await getWorkflowRun(home,s.runId,{projectKey:s.key});
    const card=run?.steps.find(x=>x.nodeId===s.id+':delivery');
    if(!card||!['succeeded','degraded'].includes(card.status))return false;
    requireOk(card.pipelineId===s.id&&card.parentNodeId===s.node&&card.summary===s.commits[0]&&
      card.status===(verified(s)?'succeeded':'degraded'),'交付回执与当前提交不匹配');
    return true;
  }
  async function board(s,status){
    if(!s.runId)return;
    // Reserve a delivery card before dispatch. Keep its slot across rounds so
    // hitting the detail limit cannot hide a running or blocked pipeline.
    const common={runId:s.runId,projectKey:s.key,parentNodeId:s.node,dynamic:true,pipelineId:s.id};
    const delivery=async(state,extra={})=>{
      const result=await updateWorkflowStep(home,{...common,nodeId:s.id+':delivery',title:'流水线交付',
        status:state,reason:s.reason,...extra});
      if(result.ignored)throw Error('流水线交付已经结束');
    };
    try{
      if(!s.boardLinked||s.boardPaused){
        await delivery('running');s.boardLinked=true;s.boardPaused=false;
      }
      try{
        await updateWorkflowStep(home,{...common,nodeId:s.id+':'+s.step,
          title:labels[s.phase]+'（第 '+s.round+' 轮）',status,reason:s.reason,
          summary:status==='running'?undefined:s.phase==='test'?s.test?.message:s.phase==='review'?s.review?.reason:undefined});
      }catch(e){
        if(e.message!=='Workflow step limit reached')throw e;
        if(!s.boardCompact)await log(s,'看板明细已满，后续轮次详见流水线日志');
        s.boardCompact=true;
      }
      if(status==='blocked'){
        s.boardPaused=true;await delivery('blocked');
      }else if(s.phase==='remaining'&&status==='succeeded'){
        if(verified(s))await delivery('succeeded',{deliveryVerified:true,summary:s.commits[0],
          replacedPipelines:await predecessors(s)});
        else await delivery('degraded',{summary:s.commits[0],degradedReason:'缺少通过的测试与审查证据'});
      }
    }catch(e){
      await log(s,'看板更新失败：'+e.message);
      // Older callers use a missing board for log-only execution. Once bound,
      // never proceed when the delivery record could not be written.
      if(status!=='blocked'&&(s.boardLinked||e.message==='Workflow step limit reached'))throw e;
    }
  }
  async function run(id,resuming=false,trustTests=false){
    return withLock(file(id)+'.lock',async()=>{
      const settings=resuming?await localConfig(join(configDir,'config.json')):config;
      const effectiveTest=s=>testConfig(settings,s.repo,s.testCommand);
      const s=await locked(async()=>{
        const r=await read(id);
        if(r.status==='succeeded'||r.exhausted||r.supersededBy)return r;
        requireOk(resuming||r.status==='queued','运行未排队，请检查状态或使用 resume');
        if(!resuming){
          const queued=await expiredQueue(r);
          if(queued!==r){await save(queued);return queued;}
        }else{
          if((r.manualStop||await readJson(file(id)+'.stop'))&&
            (r.phase==='build'&&r.dispatch?.step===r.step||r.phase==='review'&&(r.reviewDispatch||r.review?.pendingReview)))
            return {...r,status:'blocked',reason:'原代理任务已人工停止，已保留现场与原任务关联'};
          if(trustTests===true)r.trustTests=true;
          await atomicJson(file(id)+'.stop',false);
        }
        delete r.timeout;
        delete r.manualStop;
        return reserve({...r,status:'running',pid:process.pid,reason:null,step:r.step??1});
      });
      if(s.status!=='running')return s;
      const controller=new AbortController(),{signal}=controller;
      const runDeadline=clock.now()+configured.runMs;
      const runTimeout=()=>new PipelineTimeout('run',{id,phase:s.phase,limitMs:configured.runMs,
        jobId:s.phase==='build'?s.dispatch?.ref.requestId:s.phase==='review'?s.reviewDispatch?.jobId:undefined,
        operation:s.phase==='build'?'等待实现任务回执':labels[s.phase]});
      const checkStop=async()=>{
        if(await readJson(file(id)+'.stop'))controller.abort(Error(stopped));
        if(clock.now()>=runDeadline)controller.abort(runTimeout());
        signal.throwIfAborted();
      };
      const runTimer=clock.setTimeout(()=>controller.abort(runTimeout()),configured.runMs);
      let timer,workers;
      const rework=feedback=>{
        s.feedback=feedback;
        if(s.round>=s.maxRounds){
          s.exhausted=true;
          throw Error('已用尽返工轮次：'+feedback.slice(0,500));
        }
        return 'rework';
      };
      const step=async()=>{
        const path=s.path;
        if(s.phase!=='prepare')await verifyTree(s);
        signal.throwIfAborted();
        switch(s.phase){
          case 'prepare':
            await prepare(s);
            return 'build';
          case 'build':
            await build(s,workers.adapters.codex,()=>save(s),new DispatchJournal(home),signal,checkStop);
            return 'stage';
          case 'test':{
            const tc=effectiveTest(s);
            const command=commandHash(tc);
            if(s.test?.status==='passed'&&s.test.step===s.step&&s.test.treeHash===s.tree&&
              s.test.commandHash===command&&s.trustTests&&tc){
              requireOk(!await unstaged(path)&&await git(path,'write-tree')===s.tree,dirtyWorkspace);
              return 'review';
            }
            const t=s.test={...await tests(s,tc,signal),step:s.step,treeHash:s.tree,
              command:redactData(tc?.command??null),commandHash:command};
            await save(s);
            await log(s,t.message);
            signal.throwIfAborted();
            if(t.status==='passed'||t.status==='skipped')return 'review';
            if(t.status==='timed_out')throw new PipelineTimeout('run',{id,phase:s.phase,limitMs:tc.timeoutMs,operation:'项目测试'});
            requireOk(t.status==='failed'&&(t.exitCode!=null||t.signal),t.message);
            return rework(t.message+'\n'+t.stdout+'\n'+t.stderr);
          }
          case 'stage':{
            await git(path,'add','-A',...files);
            s.tree=await stagedTree(s);
            return 'test';
          }
          case 'review':{
            requireOk(await git(path,'write-tree')===s.tree,'暂存树已变化，请核对现场');
            const previous=s.reviewDispatch??(s.review?.treeHash===s.tree?s.review.pendingReview:undefined);
            const r=await reviewStaged({repo:path,builder:s.builder,config:{...s.reviewer,reviewWaitMs:configured.reviewWaitMs},
              adapters:workers.adapters,ledger,scope:id,transport:{signal,clock,previous,checkActive:checkStop,
                checkpoint:pending=>save(Object.assign(s,{reviewDispatch:pending}))}});
            await checkStop();
            requireOk(r.treeHash===s.tree,'审查对象已变化');
            s.review=r;
            s.reviewAttempts++;
            await log(s,r.reason);
            if(r.timeout)throw Object.assign(Error(r.reason),{timeout:r.timeout});
            requireOk(!r.pendingReview&&r.reason!==REVIEW_WAITING,r.reason);
            delete s.reviewDispatch;
            requireOk(r.reason!==REVIEW_TOO_LARGE,'审查正文超过 48KiB，请手动按功能拆分，只暂存第一部分后执行 resume');
            const blocking=[];
            for(const f of r.findings??[]){
              const line=[f?.severity,f?.file,f?.line,f?.message].filter(Boolean).join(' ');
              if(['P2','P3'].includes(f?.severity))s.suggestions.push(line);
              if(['P0','P1'].includes(f?.severity))blocking.push(line);
            }
            if(r.passed)return 'commit';
            requireOk(blocking.length,r.reason);
            return rework('请修复审查阻断问题：\n'+blocking.join('\n'));
          }
          case 'commit':{
            const d=await inspectStagedDiff(path,s.reviewer);
            requireOk(!d.isMerge&&d.baseCommit===baseline(s)&&s.review.passed&&d.treeHash===s.test.treeHash&&d.treeHash===s.review.treeHash&&d.baseTreeHash===s.review.baseTreeHash&&
              (await ledger.findReviewReceipt(d))?.passed,'审查回执与当前暂存树或基线不匹配');
            const message=commitMessage(s);
            await checkStop();
            // 先保存提交意图，续跑时按已记录的基线和审查树核对。
            s.phase='committing';
            await save(s);
            try{await git(path,'commit','--cleanup=verbatim','-m',message)}
            catch(e){
              // 仅明确失败且基线未动时允许续跑重新校验并提交，其余情况只核对结果。
              if(Number.isInteger(e.code)&&e.code!==0&&d.baseCommit&&
                await git(path,'rev-parse','HEAD').catch(()=>null)===d.baseCommit)
                s.phase='commit';
              throw e;
            }
            return 'committing';
          }
          case 'committing':{
            const head=await git(path,'rev-parse','HEAD');
            const [tree,...parents]=(await git(path,'rev-parse',head+'^{tree}',head+'^@')).split(/\r?\n/);
            requireOk(parents.length===1&&parents[0]===baseline(s)&&s.review.passed&&tree===s.review.treeHash,
              '无法确认提交结果，请手动核对，未重复提交');
            s.commits.push(head);
            return 'remaining';
          }
          case 'remaining':{
            const dirty=await git(path,'status','--porcelain','--untracked-files=all',...files);
            requireOk(!dirty,'提交后出现额外改动，已保留现场');
            return 'done';
          }
          default:throw Error('无法识别阶段');
        }
      };
      try{
        workers=agents(settings,ledger,s,adapters,signal,checkStop,clock,configured.connectionMs);
        timer=setInterval(()=>checkStop().catch(e=>controller.abort(e)),250);
        if(resuming&&s.phase==='committing'){
          await verifyTree(s);
          if(await git(s.path,'rev-parse','HEAD')===baseline(s))s.phase='commit';
        }
        if(resuming&&['test','review','commit'].includes(s.phase)){
          await verifyTree(s);
          // 只读取手工选定的暂存范围，续跑不再自动暂存其余文件。
          const tree=await stagedTree(s);
          if(tree!==s.tree||s.test?.treeHash!==tree||s.test?.commandHash!==commandHash(effectiveTest(s))){
            if(tree!==s.tree)delete s.reviewDispatch;
            s.tree=tree;
            s.phase='test';
            delete s.test;
            delete s.review;
          }
        }
        while(s.phase!=='done'){
          await checkStop();
          await log(s,'第 '+s.round+' 轮，'+labels[s.phase]);
          const replay=await delivered(s);
          if(!replay)await board(s,'running');
          const next=await step();
          await checkStop();
          if(next!==s.phase||next==='committing'){
            if(!replay)await board(s,next==='rework'?'failed':'succeeded');
            if(s.phase==='build'&&next==='stage')Object.assign(s,s.dispatch.answer);
            s.step++;
          }
          if(next==='rework')s.round++;
          s.phase=next==='rework'?'build':next;
          await save(s);
        }
        s.status='succeeded';
      }catch(e){
        s.status='blocked';
        const manual=signal.reason?.message===stopped||await readJson(file(id)+'.stop').catch(()=>false);
        const failure=signal.reason??e;
        if(manual){s.manualStop=true;controller.abort(Error(stopped));}
        else if(failure?.timeout)s.timeout=failure.timeout;
        s.reason=manual?stopped:errorText(failure).slice(0,2000);
        await board(s,'blocked');
      }finally{
        clearInterval(timer);
        clock.clearTimeout(runTimer);
        workers?.close();
        s.pid=null;
        await save(s);
        await log(s,states[s.status]+' '+(s.reason??s.commits.join(' ')));
      }
      return s;
    },{waitMs:0}).catch(e=>{throw Error(errorText(e),{cause:e})});
  }
  async function stop(id,reason=stopped){
    return locked(async()=>{
      const s=await read(id);
      if(s.status==='running'&&isProcessAlive(s.pid)){
        await atomicJson(file(id)+'.stop',true);
        return {...s,reason:'已请求停止'};
      }
      if(['queued','running'].includes(s.status)||(s.status==='blocked'&&reason===stopped)){
        Object.assign(s,{status:'blocked',pid:null,reason,timeout:undefined});
        if(reason===stopped)s.manualStop=true;
        await save(s);
      }
      return s;
    });
  }
  async function merge(id,target){
    const s=await read(id);
    requireOk(s.status==='succeeded','运行未完成，不能合并');
    // 只复用仓库检查，合并时不加载或执行项目测试命令。
    const projectBindings=config.projectBindings?.map(b=>({repoPath:b?.repoPath}));
    const r=await checkWorktreeMerge({projectBindings},{repoPath:s.repo,worktreePath:s.path,targetBranch:target??s.base,runTests:false});
    requireOk(s.commits.length===1&&r.worktreeHead===s.commits[0],'工作树 HEAD 与唯一交付提交不一致');
    requireOk(s.test?.status!=='skipped','已跳过测试，不能合并');
    const [tree,...parents]=(await git(s.repo,'rev-parse',r.worktreeHead+'^{tree}',r.worktreeHead+'^@')).split(/\r?\n/);
    requireOk(parents.length===1&&parents[0]===s.worktree.base,'交付提交与运行基线不匹配');
    requireOk(s.test?.status==='passed'&&s.test.commandHash&&s.review?.passed&&tree===s.test.treeHash&&tree===s.review.treeHash,
      '交付提交的树缺少匹配的测试或审查通过记录');
    if(r.ready){
      // 在 PowerShell 双引号内按字面保留主仓库路径。
      const repo=s.repo.replace(/[`$"]/g,'`$&');
      r.command=`git -C "${repo}" merge --ff-only ${r.worktreeHead}`;
    }
    return r;
  }
  return {start,status,run,resume:(id,trustTests)=>run(id,true,trustTests),stop,merge};
}

async function detach(cli,s,configDir,print){
  const out=await open(s.logPath,'a+',0o600);
  try{
    const child=spawn(process.execPath,[import.meta.filename,'worker',s.id],{detached:true,windowsHide:true,
      stdio:['ignore',out.fd,out.fd],env:{...process.env,WARP_CONFIG_DIR:resolveConfigDir({configDir})}});
    await once(child,'spawn');
    child.unref();
    const deadline=Date.now()+5000;
    for(;;){
      let current=await cli.status(s.id);
      const exit=child.exitCode??child.signalCode;
      // 读取排队记录期间进程可能已写入最终状态并退出。
      if(exit!=null&&current.status==='queued')current=await cli.status(s.id);
      if(current.status==='blocked'||(exit!=null&&(exit!==0||current.status==='queued'))){
        const {buffer,bytesRead}=await out.read(Buffer.alloc(4096),0,4096,Math.max(0,(await out.stat()).size-4096));
        const reason=[exit!=null?`后台进程提前退出（${exit}）`:null,current.reason].filter(Boolean).join('，')||'后台运行已阻塞';
        if(current.status==='queued')await cli.stop(s.id,reason);
        print(`${reason}。日志 ${s.logPath}，日志末尾：${redact(buffer.toString('utf8',0,bytesRead).trim())||'无输出'}`);
        return 1;
      }
      if(current.status!=='queued')return 0;
      if(Date.now()>=deadline){
        print('尚未确认后台进程启动，请用 status 查看进度。日志 '+s.logPath);
        return 1;
      }
      await delay(50);
    }
  }finally{await out.close()}
}
function format(s){
  return [s.id,s.branch,states[s.status],labels[s.phase],'第 '+s.round+' 轮',s.test?.message,s.reason,
    s.worktree?.path,s.commits.join(' '),'日志 '+s.logPath].filter(Boolean).join(' · ');
}
export async function main(argv,{print=console.log,...options}={}){
  try{
    const [cmd,...args]=argv;
    requireOk(['start','status','resume','stop','merge','worker','manager','manager-status'].includes(cmd),'可用命令为 start、status、resume、stop、merge');
    const fields=cmd==='start'?'repo branch task base builder reviewer max-rounds test title run-id node':cmd==='merge'?'target':'';
    const flags=Object.fromEntries(fields.split(' ').filter(Boolean).map(k=>[k,{type:'string'}]));
    if(['start','resume'].includes(cmd))flags['trust-tests']={type:'boolean'};
    if(cmd==='start')Object.assign(flags,{managed:{type:'boolean'},detach:{type:'boolean'},trailer:{type:'string',multiple:true}});
    const {values,positionals}=parseArgs({args,options:flags,allowPositionals:true});
    const [id]=positionals;
    if(['manager','manager-status'].includes(cmd)){
      requireOk(!id,'管理进程命令不接受任务号');
      const {managerFor}=await import('./managed-pipeline.mjs');
      const manager=await managerFor(await createPipeline(options),options.configDir);
      if(cmd==='manager-status')print(JSON.stringify(await manager.read()));
      else await manager.run();
      return 0;
    }
    requireOk(positionals.length<2&&(cmd==='start'?!id:cmd==='status'||id),'请检查运行编号');
    const cli=await createPipeline(options);
    let result;
    if(cmd==='start'){
      requireOk(!(values.managed&&values.detach),'--managed 与 --detach 不可同时指定');
      const manager=values.managed?await (await import('./managed-pipeline.mjs')).managerFor(cli,options.configDir):null;
      const s=await cli.start({...values,managedConfig:manager?.configDir,trustTests:values['trust-tests'],maxRounds:values['max-rounds'],runId:values['run-id']});
      print('运行编号 '+s.id);
      if(manager){
        try{return await manager.submit(s,print);}
        catch(e){
          print('管理进程状态未确认，保留原编号，请核对 manager-status：'+errorText(e));
          return 1;
        }
      }
      if(values.detach){
        try{return await detach(cli,s,options.configDir,print)}
        catch(e){result=await cli.stop(s.id,'后台进程启动失败：'+errorText(e));}
      }else result=await cli.run(s.id);
    }else if(cmd==='status'){
      const rows=id?[await cli.status(id)]:await cli.status();
      print(rows.map(format).join('\n')||'暂无运行');
      return 0;
    }else if(cmd==='merge'){
      const r=await cli.merge(id,values.target);
      if(r.ready){
        print(`核对通过，未执行合并。请确认主仓库仍在 ${r.targetBranch} 分支后自行执行以下命令`);
        print(r.command);
      }else print('无法合并：'+r.reasons.join('，'));
      return r.ready?0:1;
    }else if(cmd==='worker')result=await cli.run(id);
    else if(cmd==='resume')result=await cli.resume(id,values['trust-tests']);
    else if(cmd==='stop')result=await cli.stop(id);
    print(format(result));
    return cmd==='stop'||result.status==='succeeded'?0:1;
  }catch(e){print('流水线错误：'+errorText(e));return 1;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)process.exitCode=await main(process.argv.slice(2));
