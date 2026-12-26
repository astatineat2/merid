import {execFile} from 'node:child_process';
import {lstat,realpath} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {startProcess} from '../adapters/adapter-contract.mjs';
import {boundProject,localPath} from './project-settings.mjs';
import {canonicalRepoKey} from './execution-route.mjs';
import {registered} from './worktree.mjs';
import {isLegacyHub} from './legacy-worktrees.mjs';
import {withLock} from './task-store.mjs';
import {redactData} from './redactor.mjs';

// 只传 Git 与测试运行必需的环境变量，不继承令牌、凭据类变量（测试代码与复核用的 git 都不可信任环境）
const KEEP_ENV=/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|TEMP|TMP|TMPDIR|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|COMMONPROGRAMFILES|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|OS|LANG|LC_ALL|TERM)$/i;
const safeEnv=()=>Object.fromEntries(Object.entries(process.env).filter(([name])=>KEEP_ENV.test(name)));
// 禁用 fsmonitor、一切 Git 传输与部分克隆的按需抓取：预检只做离线校验，不运行仓库配置的外部命令，对象缺失时直接报错。
// GIT_NO_LAZY_FETCH 旧版 Git 会忽略，此时仍由 protocol.*.allow=never 拦住传输。
const BASE=['-c','core.fsmonitor=false','-c','protocol.allow=never'];
// 单条 git 命令最多 60 秒，卡住时报错而不是让预检无限等待
const rawGit=(cwd,args,encoding='utf8')=>new Promise((ok,no)=>execFile('git',['-C',cwd,...BASE,...args],{encoding,env:{...safeEnv(),GIT_NO_LAZY_FETCH:'1'},windowsHide:true,timeout:60000,maxBuffer:16*1024*1024},(e,out)=>e?no(e.killed?Error(`git ${args.find(a=>!a.startsWith('-'))??''} 超过 60 秒未完成`,{cause:e}):e):ok(out)));
// 每次调用前重读配置（测试代码可能改过）：仓库自身（local/worktree）配置了 clean/process 过滤器就拒绝；
// 已配置的 protocol.<名>.allow 用命令行 -c 一律覆盖为 never。全局/系统级过滤器（如 Git LFS）视为可信。
async function guard(path){
  const out=await rawGit(path,['config','--show-scope','--get-regexp','^(filter\\..*\\.(clean|process)|protocol\\..*\\.allow)$']).catch(e=>{if(e.code===1)return '';throw e;});
  const over=[];
  for(const line of out.split('\n').filter(Boolean)){
    const [scope,rest='']=line.split('\t'),key=rest.split(' ')[0];
    if(key.startsWith('filter.')){if(!/^(global|system)$/.test(scope))throw Error('仓库配置了 Git 过滤器（filter.*.clean/process），为避免执行外部命令，暂不支持校验');}
    else over.push('-c',key+'=never');
  }
  return over;
}
const git=async(path,args,encoding)=>rawGit(path,[...await guard(path),...args],encoding);
// 开头的字节顺序标记也是文件名的一部分；不使用有损解码的路径探测文件系统。
const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
function decodePaths(bytes,reasons){
  const paths=[],message='存在无法无损解码的文件名，无法确认是否覆盖本地文件';
  for(let start=0,end;(end=bytes.indexOf(0,start))!==-1;start=end+1){
    try{paths.push(utf8.decode(bytes.subarray(start,end)));}
    catch{if(!reasons.includes(message))reasons.push(message);}
  }
  return paths;
}
const samePath=(a,b)=>canonicalRepoKey(a)===canonicalRepoKey(b);
// assume-unchanged（小写标记）和 skip-worktree（S）的文件不会出现在 status 里，带这类标记一律视为不干净
const hidden=async path=>(await git(path,['ls-files','-v','-z'])).split('\0').some(l=>/^([a-z]|S) /.test(l));
const clean=async path=>!(await git(path,['--no-optional-locks','status','--porcelain=v1','--untracked-files=all','--ignore-submodules=all']))&&!(await hidden(path));
// 子模块会加载其自身配置（过滤器等），预检不进入子模块，含子模块的仓库一律不报告就绪。
// 同时看索引和提交树：status 会隐藏已暂存的 gitlink 删除。
const gitlink=l=>l.startsWith('160000 ');
const hasSubmodules=async path=>(await git(path,['ls-files','--stage','-z'])).split('\0').some(gitlink);
const treeHasSubmodules=async(path,commit)=>(await git(path,['ls-tree','-r','-z',commit])).split('\0').some(gitlink);
const rev=(path,ref)=>git(path,['rev-parse','--verify',ref]).then(s=>s.trim());
const idle=async path=>{
  const admin=(await git(path,['rev-parse','--absolute-git-dir'])).trim();
  const busy=['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply','sequencer','BISECT_START'];
  return !(await Promise.all(busy.map(p=>lstat(join(admin,p)).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;})))).some(Boolean);
};
// 测试超时且未确认进程树退出的仓库（按 Git 公共目录），本进程内不再为其运行测试
const taintedRepos=new Set();
async function hasLocalConflict(path,suffix){
  const parts=suffix.split('/');
  for(const [i,part] of parts.entries()){
    path=join(path,part);
    const stat=await lstat(path).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
    if(!stat)return false;
    if(!stat.isDirectory()||i===parts.length-1)return true;
  }
  return false;
}
export function projectTestConfig({testCommand,testTimeoutMs=120000}){
  if(testCommand==null)return null;
  if(!Array.isArray(testCommand)||!testCommand.length||!testCommand[0]||testCommand.some(a=>typeof a!=='string'||a.includes('\0'))||
    !Number.isSafeInteger(testTimeoutMs)||testTimeoutMs<1||testTimeoutMs>600000)throw Error('宿主项目测试命令或超时配置无效');
  return {command:testCommand,timeoutMs:testTimeoutMs};
}
export function runProjectTests(path,{command:[bin,...args],timeoutMs,windowsVerbatimArguments},holdLock,{signal:stopSignal}={}){
  const LOCK_HOLD_MAX_MS=5*60*1000;
  const env=safeEnv();
  const started=Date.now(),closed=Promise.withResolvers();
  return new Promise(resolve=>{
    let child,timer,stopTimer,stdout='',stderr='',stopping=null,settled=false;
    const done=(status,exitCode=null,signal=null,message=null)=>{
      if(settled)return;
      settled=true;clearTimeout(timer);clearTimeout(stopTimer);stopSignal?.removeEventListener('abort',cancel);
      resolve({configured:true,status,exitCode,signal,durationMs:Date.now()-started,stdout,stderr,...(message?{message}:{})});
    };
    const cancel=()=>stop('cancelled');
    if(stopSignal?.aborted){done('cancelled');return;}
    try{child=startProcess(bin,args,{cwd:path,env,windowsVerbatimArguments,detached:process.platform!=='win32',stdio:['ignore','pipe','pipe']});}
    catch(e){done('failed',null,null,e.message);return;}
    child.stdout.setEncoding('utf8').on('data',s=>{stdout=(stdout+s).slice(-8192);});
    child.stderr.setEncoding('utf8').on('data',s=>{stderr=(stderr+s).slice(-8192);});
    child.once('error',e=>{if(!stopping&&!child.pid)done('failed',null,null,e.message);});
    child.once('close',(code,signal)=>{
      closed.resolve();
      done(stopping??(code===0?'passed':'failed'),code,signal);
    });
    function stop(status){
      if(stopping||settled)return;
      stopping=status;
      if(child.pid&&process.platform==='win32'){
        execFile('taskkill.exe',['/pid',String(child.pid),'/t','/f'],{windowsHide:true,timeout:3000},e=>{if(e&&child.exitCode===null&&child.signalCode===null)child.kill();});
      }else if(child.pid){try{process.kill(-child.pid,'SIGKILL');}catch{child.kill();}}
      stopTimer=setTimeout(()=>{
        // 等管道关闭再释放锁，但脱离进程组的后代可能一直占着管道：最多再等 5 分钟，之后关闭管道并放锁
        const cap=new Promise(r=>setTimeout(()=>{child.stdout.destroy();child.stderr.destroy();child.unref();r();},LOCK_HOLD_MAX_MS).unref());
        holdLock(Promise.race([closed.promise,cap]));
        done(stopping,null,null,'测试进程未确认退出（仓库锁最多再保留 5 分钟）');
      },3500);
    }
    timer=setTimeout(()=>stop('timed_out'),timeoutMs);
    stopSignal?.addEventListener('abort',cancel,{once:true});
  });
}

export async function checkWorktreeMerge(config,{repoPath,worktreePath,targetBranch,runTests=false}){
  if(!localPath(worktreePath))throw Error('需要工作树的本地绝对路径');
  if(typeof targetBranch!=='string'||!targetBranch||targetBranch.startsWith('-')||targetBranch.startsWith('refs/')||/\p{Cc}/u.test(targetBranch))throw Error('无效目标分支');
  if(typeof runTests!=='boolean')throw Error('runTests 必须为布尔值');
  const binding=await boundProject(config,repoPath),repo=await realpath(binding.repoPath);
  if(isLegacyHub(repo)||isLegacyHub(binding.key))throw Error('禁止操作受保护的旧工作区');
  const listed=(await git(repo,['worktree','list','--porcelain','-z'])).split('\0').filter(l=>l.startsWith('worktree ')).map(l=>l.slice(9));
  if(!listed.length||!samePath(repo,await realpath(listed[0])))throw Error('宿主绑定必须指向主工作树根目录');
  // 先与可信登记列表比对，再访问调用方给出的路径
  if(!listed.slice(1).some(p=>samePath(p,worktreePath)))throw Error('不是本仓库已登记的工作树');
  const path=await realpath(worktreePath);
  if(isLegacyHub(path))throw Error('禁止操作受保护的旧工作区');
  const verifyWorktree=async()=>{
    const {admin}=await registered({repo,path}).catch(e=>{throw Error('不是本仓库已登记的工作树',{cause:e});});
    if(isLegacyHub(await realpath(dirname(admin))))throw Error('禁止操作受保护的旧工作区');
  };
  await verifyWorktree();
  const ref='refs/heads/'+targetBranch;
  await git(repo,['check-ref-format',ref]).catch(()=>{throw Error('无效目标分支');});
  const tc=projectTestConfig(binding);
  const snapshot=async()=>{
    const [targetCommit,mainHead,worktreeHead,mainRef,mainClean,worktreeClean,mainIdle,worktreeIdle]=await Promise.all([
      rev(repo,ref+'^{commit}').catch(e=>{throw typeof e.code==='number'?Error('目标分支不存在'):e;}),rev(repo,'HEAD'),rev(path,'HEAD'),
      git(repo,['symbolic-ref','--quiet','HEAD']).then(s=>s.trim(),e=>{if(e.code===1)return null;throw e;}),clean(repo),clean(path),idle(repo),idle(path),
    ]);
    const canFastForward=await git(repo,['merge-base','--is-ancestor',targetCommit,worktreeHead]).then(()=>true,e=>{if(e.code===1)return false;throw e;});
    return {targetCommit,mainHead,worktreeHead,targetCheckedOut:mainRef===ref,mainClean,worktreeClean,mainIdle,worktreeIdle,canFastForward};
  };
  const inspect=async holdLock=>{
    await verifyWorktree();
    const before=await snapshot(),reasons=[];
    // 子模块的改动不在干净检查范围内，含子模块时先报告并且不启动测试；测试后再查一次（测试可能新暂存 gitlink）
    const findSubmodules=async s=>await hasSubmodules(repo)||await hasSubmodules(path)||await treeHasSubmodules(repo,s.targetCommit)||await treeHasSubmodules(repo,s.worktreeHead);
    const submodules=await findSubmodules(before);
    let tests=tc?{configured:true,status:'not_run',message:'已配置但未运行'}:{configured:false,status:'not_configured'};
    if(tc&&runTests&&taintedRepos.has(binding.key))tests={configured:true,status:'not_run',message:'上次测试进程未确认退出，重启宿主前不再运行该仓库的测试'};
    else if(tc&&runTests&&!submodules&&before.mainClean&&before.worktreeClean&&before.mainIdle&&before.worktreeIdle){
      tests=await runProjectTests(path,tc,holdLock);
      // 超时后无法确认整棵进程树已退出（管道关闭不代表后代都结束），一律标记，宿主重启前不再运行该仓库测试
      if(tests.status==='timed_out')taintedRepos.add(binding.key);
    }
    const after=runTests?await snapshot():before;
    if(submodules||(runTests&&await findSubmodules(after)))reasons.push('含子模块，暂不支持校验');
    if(runTests){
      await verifyWorktree();
      if(['mainHead','worktreeHead','targetCommit','targetCheckedOut'].some(k=>before[k]!==after[k]))reasons.push('检查期间 HEAD 或目标分支发生变化');
    }
    if(!after.targetCheckedOut||after.mainHead!==after.targetCommit)reasons.push('主仓库未检出目标分支');
    if(!after.mainClean)reasons.push('主仓库工作树不干净');
    if(!after.worktreeClean)reasons.push('待合入工作树不干净');
    if(!after.mainIdle||!after.worktreeIdle)reasons.push('存在尚未结束的 Git 操作');
    if(!after.canFastForward)reasons.push('目标分支无法快进到工作树 HEAD');
    if(tc&&tests.status!=='passed')reasons.push(tests.message??'测试未通过');
    const {targetCommit,worktreeHead}=after;
    const diffArgs=['diff','--no-ext-diff','--no-textconv'];
    const [stat,names]=await Promise.all([
      git(repo,[...diffArgs,'--stat',targetCommit,worktreeHead,'--']),
      git(repo,[...diffArgs,'--name-only','--no-renames','-z',targetCommit,worktreeHead,'--'],null),
    ]);
    const paths=decodePaths(names,reasons);
    // 主仓库里被忽略的本地文件若与待合入改动同路径，快进会静默覆盖且无法从 Git 恢复
    // 一次列出被忽略的条目（--directory 把被忽略目录合并为 "dir/"），不把改动路径放进命令行；
    // 折叠目录内的改动要探测实际条目，不能把整个目录视为冲突。
    const ignoredEntries=paths.length?decodePaths(await git(repo,['ls-files','--others','--ignored','--exclude-standard','--directory','-z'],null),reasons):[];
    // 按仓库的 core.ignorecase（Git 按文件系统探测设置）决定是否忽略大小写，而不是按操作系统
    const ignoreCase=(await git(repo,['config','--type=bool','core.ignorecase']).then(s=>s.trim(),e=>{if(e.code===1)return '';throw e;}))==='true';
    const fold=s=>ignoreCase?s.toLowerCase():s;
    const ignored=[];
    for(const entry of ignoredEntries){
      const directory=entry.endsWith('/'),k=fold(directory?entry.slice(0,-1):entry);
      for(const p of paths){
        const q=fold(p);
        if(q===k||k.startsWith(q+'/')||(!directory&&q.startsWith(k+'/'))||
          (directory&&q.startsWith(k+'/')&&await hasLocalConflict(join(repo,entry),p.split('/').slice(entry.slice(0,-1).split('/').length).join('/')))){
          ignored.push(entry);break;
        }
      }
    }
    if(ignored.length)reasons.push('主仓库有被忽略的本地文件会被覆盖：'+ignored.slice(0,5).join('、'));
    return redactData({repoPath:repo,worktreePath:path,targetBranch,...after,diff:{stat,paths},tests,ready:!reasons.length,reasons});
  };
  if(!runTests)return inspect();
  const early=Promise.withResolvers();
  const locked=withLock(join(binding.key,'warp-merge.lock'),async()=>{
    let pending;
    try{
      // 未确认退出的测试可能留下后代进程：标记该仓库，重启宿主前不再运行其测试，避免与残留进程并发
      const report=await inspect(closed=>{pending=closed;taintedRepos.add(binding.key);});
      if(pending)early.resolve(report);
      return report;
    }catch(e){
      if(pending)early.reject(e);
      throw e;
    }finally{
      // 宽限后可以报告失败，但仍等管道关闭再释放锁。
      if(pending)await pending;
    }
  },{ttlMs:660000});
  return Promise.race([locked,early.promise]);
}
