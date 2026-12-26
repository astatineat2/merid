import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join,relative,resolve} from 'node:path';
import {chmod,copyFile,lstat,mkdir,open,readFile,realpath,rename,writeFile,unlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {DEFAULT_WORKFLOW} from './workflow-engine.mjs';
import {withLock} from './task-store.mjs';
import {redact,redactData} from './redactor.mjs';
import {hasUserTrailer} from './commit-trailers.mjs';
import {checkRouteForCommit,hasRouteChangedWaiver} from './execution-route.mjs';
const exec=promisify(execFile);
async function git(repo,args,opts={}){
  const pending=exec('git',['-C',repo,...args],{windowsHide:true,timeout:15000,maxBuffer:16*1024*1024,...opts});
  pending.child.stdin.end();return (await pending).stdout;
}
async function optionalStat(file){try{return await lstat(file)}catch(e){if(e.code==='ENOENT')return null;throw e}}
const exclusions=['**/dist/**','hosts/web-console/index.html','**/*.lock','**/package-lock.json','**/pnpm-lock.yaml','**/yarn.lock','test/**','tests/**','**/*.test.*'];
function glob(pattern){
  let s='^';for(let i=0;i<pattern.length;i++){
    if(pattern[i]!=='*')s+=('\\^$.*+?()[]{}|'.includes(pattern[i])?'\\':'')+pattern[i];
    else if(pattern[i+1]!=='*')s+='[^/]*';
    else {i++;if(pattern[i+1]==='/'){i++;s+='(?:.*/)?'}else s+='.*'}
  }return new RegExp(s+'$');
}
const ignored=exclusions.map(glob),excluded=p=>ignored.some(re=>re.test(p));
function parseNumbers(raw){const parts=raw.split('\0'),rows=[];for(let i=0;parts[i];){
  const m=/^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(parts[i++]);if(!m)throw Error('无法解析暂存统计');
  const paths=m[3]?[m[3]]:[parts[i++],parts[i++]];rows.push({paths,lines:(Number(m[1])||0)+(Number(m[2])||0)});
}return rows;}
async function countFileLines(file){
  if(!(await lstat(file).catch(()=>null))?.isFile())return 0;
  const h=await open(file,'r');try{
    let lines=0,last=-1,binary=false;const buf=Buffer.allocUnsafe(65536);
    for(;;){const {bytesRead}=await h.read(buf,0,buf.length,null);if(!bytesRead)break;
      const chunk=buf.subarray(0,bytesRead);if(chunk.includes(0)){binary=true;break}
      for(const n of chunk)if(n===10)lines++;last=chunk.at(-1);
    }
    return binary?0:lines+Number(last!==-1&&last!==10);
  }finally{await h.close()}
}
async function changes(repo,flags){const common=['diff',...flags,'--no-ext-diff','--no-textconv','-M','-z'];
  const [num,status]=await Promise.all([git(repo,[...common,'--numstat','--']),git(repo,[...common,'--name-status','--'])]);
  const parts=status.split('\0'),added=new Set();
  for(let i=0;parts[i];){
    const kind=parts[i++],p=parts[i++];
    if(/^[RC]/.test(kind)){
      const dest=parts[i++];
      if(/^core\/[^/]+\.mjs$/.test(dest)&&!/^core\/[^/]+\.mjs$/.test(p))added.add(dest);
    }else if(kind==='A')added.add(p);
  }
  const rows=parseNumbers(num);
  for(const row of rows){
    if(row.paths.length===2&&excluded(row.paths[0])&&!excluded(row.paths[1])){
      row.lines=Math.max(row.lines,await countFileLines(join(repo,row.paths[1])));
    }
  }
  return {rows,added};
}
function summarize(repoPath,sets,config,extra={}){
  const {directBudgetLines,trigger,protectedPaths}={...DEFAULT_WORKFLOW.delivery.review,...config},patterns=protectedPaths.map(glob);
  const hits=new Set(),files=new Set();let effectiveLines=0;
  for(const {rows,added} of sets)for(const {paths,lines} of rows){files.add(paths.at(-1));if(paths.some(p=>!excluded(p)))effectiveLines+=lines;
    for(const p of paths)if(patterns.some(r=>r.test(p))||added.has(p)&&/^core\/[^/]+\.mjs$/.test(p))hits.add(p);
  }
  const reasons=[];if(effectiveLines>directBudgetLines)reasons.push('有效改动 '+effectiveLines+' 行，超过额度 '+directBudgetLines+' 行（超出 '+(effectiveLines-directBudgetLines)+' 行）');
  if(hits.size)reasons.push('受保护路径：'+[...hits].join('、'));if(trigger==='always')reasons.push('配置要求始终审查');
  return {repoPath,...extra,totalFiles:files.size,effectiveLines,directBudgetLines,trigger,protectedHits:[...hits],requiresReview:!!reasons.length,reasons};
}
async function top(repo){return (await git(resolve(repo),['rev-parse','--show-toplevel'])).trimEnd()}
async function baseTree(repo){
  try{return (await git(repo,['rev-parse','--verify','HEAD^{tree}'])).trim()}
  catch(e){if(e.code!==128)throw e;return (await git(repo,['mktree'])).trim()}
}
async function baseCommit(repo){
  try{return (await git(repo,['rev-parse','--verify','HEAD'])).trim()}
  catch(e){if(e.code!==128)throw e;return null}
}
// git write-tree may take index.lock even for a read-only review. Serialize only
// this operation per checkout. Each caller still takes two fresh snapshots.
const indexReads=new Map();
async function readIndexTree(repoPath){
  const prior=indexReads.get(repoPath)??Promise.resolve();
  const current=prior.then(()=>git(repoPath,['write-tree']));
  const done=current.then(()=>{},()=>{});
  indexReads.set(repoPath,done);
  try{return (await current).trim()}
  finally{if(indexReads.get(repoPath)===done)indexReads.delete(repoPath)}
}
export async function inspectStagedDiff(repoPath,reviewConfig){
  repoPath=await top(repoPath);const [headCommit,baseTreeHash,treeHash]=await Promise.all([baseCommit(repoPath),baseTree(repoPath),readIndexTree(repoPath)]);
  // Without an explicit rev, diff --cached compares against the empty tree on an unborn branch.
  const set=await changes(repoPath,['--cached']);const mergePath=(await git(repoPath,['rev-parse','--git-path','MERGE_HEAD'])).trimEnd();
  const [afterCommit,afterBase,afterTree]=await Promise.all([baseCommit(repoPath),baseTree(repoPath),readIndexTree(repoPath)]);
  if(treeHash!==afterTree||baseTreeHash!==afterBase||headCommit!==afterCommit)throw Error('暂存树或基线已变化，请重试');
  return summarize(repoPath,[set],reviewConfig,{baseCommit:headCommit,baseTreeHash,treeHash,isMerge:!!await optionalStat(resolve(repoPath,mergePath))});
}
export async function inspectWorkspaceRoute(repoPath,reviewConfig){
  repoPath=await top(repoPath);const [index,work,others]=await Promise.all([changes(repoPath,['--cached']),changes(repoPath,[]),git(repoPath,['ls-files','--others','--exclude-standard','-z'])]);
  const added=new Set(others.split('\0').filter(Boolean)),rows=[];
  for(const p of added){const lines=excluded(p)?0:await countFileLines(join(repoPath,p));rows.push({paths:[p],lines})}
  return summarize(repoPath,[index,work,{rows,added}],reviewConfig);
}
// Read immutable tree objects. A concurrent git add cannot substitute a different patch under the receipt hash.
export async function readReviewDiff(repo,treeHash,parentHash,protectedHits=[]){
  const parent=parentHash||await baseTree(repo);
  if(!parent)throw Error('无法确定基准树');
  const cap=48*1024,common=['diff','--no-color','--no-ext-diff','--no-textconv','-M',parent,treeHash,'--'];
  const excludedProtected=[...new Set((protectedHits??[]).filter(p=>typeof p==='string'&&excluded(p)))];
  try{
    const mainBuf=await git(repo,[...common,...exclusions.map(p=>':(top,exclude,glob)'+p)],{encoding:'buffer',maxBuffer:cap+1});
    const protBuf=excludedProtected.length?await git(repo,[...common,...excludedProtected],{encoding:'buffer',maxBuffer:cap+1}):Buffer.alloc(0);
    if(mainBuf.length+protBuf.length>cap)return {truncated:true,hasBinary:false,text:''};
    const raw=(mainBuf.toString('utf8')+(protBuf.length?'\n'+protBuf.toString('utf8'):'')).trim();
    if(/^Binary files .+ differ$/m.test(raw)||/^GIT binary patch$/m.test(raw))return {truncated:false,hasBinary:true,text:''};
    // Mask the complete patch before splitting lines (multiline keys), then mask dotenv/yaml assignments behind diff prefixes.
    const text=redact(raw).split('\n').map(l=>/^[+ -]/.test(l)?l[0]+redact(l.slice(1)):l).join('\n');
    return {truncated:false,hasBinary:false,text};}
  catch(e){if(e.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER')return {truncated:true,hasBinary:false,text:''};throw e}
}
export const hasUserWaiver=messageText=>hasUserTrailer(messageText,/^Review-Waived:[ \t]*(.+)$/i);
export async function checkCommitGuard({repoPath,commitMessageFile,reviewConfig,ledger,stateHome=null,now=Date.now()}){
  const s=await inspectStagedDiff(repoPath,reviewConfig);
  const check=async activeRoute=>{
    let mode;
    if(s.isMerge||!s.requiresReview)mode='direct';else if(hasUserWaiver(await readFile(commitMessageFile,'utf8')))mode='waived';
    else {
      const receipt=await ledger.findReviewReceipt({repoPath:s.repoPath,baseTreeHash:s.baseTreeHash,treeHash:s.treeHash});
      if(receipt?.passed===true)mode='reviewed';
    }
    if(!mode)return redactData({allow:false,message:`✖ 经纬 · 提交需先独立审查\n  · ${s.reasons.join('\n  · ')}\n→ 运行 agent_orchestrate(action="review_staged")，通过后重新提交\n→ 用户明确要求跳过：提交信息末尾另起空行后写 Review-Waived: user\n  （审查绑定暂存树 ${s.treeHash.slice(0,7)}，审查后再改暂存内容需重审）`});
    if(activeRoute?.mode==='formation'&&activeRoute.builderAgent&&activeRoute.builderAgent!=='host'){
      if(!hasRouteChangedWaiver(await readFile(commitMessageFile,'utf8'))&&
        !await ledger.findBuilderDispatch({repoPath:s.repoPath,since:activeRoute.decidedAt,agent:activeRoute.builderAgent,routeId:activeRoute.routeId,batchId:activeRoute.batchId})){
        return redactData({allow:false,message:'已拍板 formation，但缺少 '+activeRoute.builderAgent+' 在本仓库的实现派活记录。请先派活，或用 route_decide 重新拍板；用户已明确变更路由时，可在提交信息末段写 Route-Changed: user。'});
      }
    }
    await ledger.append('guard',{type:'route',route:mode,repoPath:s.repoPath,baseTreeHash:s.baseTreeHash,treeHash:s.treeHash,effectiveLines:s.effectiveLines});
    return {allow:true,mode};
  };
  return stateHome&&!s.isMerge?checkRouteForCommit(stateHome,{repoPath:s.repoPath,baseCommit:s.baseCommit,baseTreeHash:s.baseTreeHash,treeHash:s.treeHash,now},check):check(null);
}
const begin='# BEGIN CODEX-DUAL-BRIDGE GUARD',end='# END CODEX-DUAL-BRIDGE GUARD';
const inside=(root,target)=>{const rel=relative(resolve(root),resolve(target));return rel===''||(!rel.startsWith('..')&&!/^[a-zA-Z]:/.test(rel))};
async function realOrSelf(p){try{return await realpath(p)}catch{return resolve(p)}}
async function hookPaths(repo){
  repo=await top(repo);
  const commonDir=resolve(repo,(await git(repo,['rev-parse','--git-common-dir'])).trimEnd());
  let dir;try{dir=(await git(repo,['config','--path','--get','core.hooksPath'])).trimEnd()}catch(e){if(e.code!==1)throw e}
  const hooksDir=resolve(repo,dir??(await git(repo,['rev-parse','--git-path','hooks'])).trimEnd());
  const [realRepo,realCommon,realHooks]=await Promise.all([realOrSelf(repo),realOrSelf(commonDir),realOrSelf(hooksDir)]);
  const shared=Boolean(dir)&&!inside(realRepo,realHooks)&&!inside(realCommon,realHooks);
  return {hooksDir,hookPath:join(hooksDir,'commit-msg'),shared};
}
export async function getGitHookStatus(repo){const paths=await hookPaths(repo),{hookPath}=paths;const stat=await optionalStat(hookPath);
  const text=stat?.isFile()?await readFile(hookPath,'utf8'):'';const ours=text.split(/\r?\n/).includes(begin)&&text.split(/\r?\n/).includes(end);
  return {...paths,status:ours?(await optionalStat(hookPath+'.pre-warp')?'chained':'installed'):'not_installed'};}
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
export async function installCommitMsgHook(repo,configDir){const {hookPath,hooksDir,shared}=await hookPaths(repo);
  if(shared)throw Error('检测到仓库外部的共享 core.hooksPath，为免影响其他仓库已停止自动写入');
  await mkdir(hooksDir,{recursive:true});
  return withLock(hookPath+'.warp-lock',async()=>{
    const prev=await getGitHookStatus(repo);
    const orig=await optionalStat(hookPath),backup=hookPath+'.pre-warp',hasBackup=!!await optionalStat(backup);
    if(prev.status==='not_installed'&&hasBackup)throw Error('原钩子备份已存在，未更改');
    const chained=prev.status==='chained'||(prev.status==='not_installed'&&Boolean(orig));
    const script=resolve(import.meta.dirname,'../scripts/commit-msg-guard.mjs').replaceAll('\\','/');
    const pinnedDir=configDir?resolve(configDir).replaceAll('\\','/'):null;
    const cmd='exec node '+quote(script)+' "$1"'+(pinnedDir?' '+quote(pinnedDir):'');
    const body=['#!/bin/sh',begin,...(chained?['"$(dirname "$0")/commit-msg.pre-warp" "$@" || exit $?']:[]),cmd,end,''].join('\n');
    const tmp=hookPath+'.'+randomUUID();await writeFile(tmp,body,{flag:'wx',mode:0o755});
    try{
      await chmod(tmp,0o755);
      // Copy original to backup while original stays live, then atomically replace hookPath (zero hookless window).
      if(prev.status==='not_installed'&&orig){await copyFile(hookPath,backup);await chmod(backup,0o755).catch(()=>{})}
      await rename(tmp,hookPath);
    }catch(e){
      if(prev.status==='not_installed'&&orig)await unlink(backup).catch(()=>{});
      throw e;
    }finally{await unlink(tmp).catch(e=>{if(e.code!=='ENOENT')throw e})}
    return getGitHookStatus(repo);
  });}
