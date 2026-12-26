import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';
import {atomicJson,readJson,withLock} from './task-store.mjs';
import {redactData} from './redactor.mjs';
import {hasUserTrailer} from './commit-trailers.mjs';

export const VALID_ROUTES=Object.freeze(['formation','direct_review','direct']);
export const DEFAULT_TTL_MS=24*60*60*1000;
const git=promisify(execFile);
export function canonicalRepoKey(repoPath){
  const path=resolve(repoPath);return process.platform==='win32'?path.toLowerCase():path;
}
async function revParse(path,...args){
  // These queries name their repository explicitly, even when invoked inside another Git hook.
  // listProjects distinguishes the no-repository diagnostic from Git failures.
  const env={...process.env,LC_ALL:'C',LANGUAGE:'C'};for(const name of ['GIT_DIR','GIT_WORK_TREE','GIT_COMMON_DIR'])delete env[name];
  const {stdout}=await git('git',['-C',path,'rev-parse',...args],{env,windowsHide:true,timeout:5000});
  return stdout.replace(/\r?\n$/,'');
}
export async function resolveRepoIdentity(repoPath,{strictGit=false}={}){
  const path=resolve(repoPath);
  try {return canonicalRepoKey(await realpath(await revParse(path,'--path-format=absolute','--git-common-dir')));}
  catch(e){if(strictGit)throw e;return canonicalRepoKey(await realpath(path).catch(()=>path));}
}
export async function dispatchIdentity(repoPath,{routeId,batchId}={}){
  return {...(repoPath?{repoPath:await resolveRepoIdentity(repoPath)}:{}),...(routeId?{routeId,batchId:batchId??null}:{})};
}
export async function resolveGitTop(repoPath){
  const path=resolve(repoPath);
  try {return resolve(await revParse(path,'--show-toplevel'));}
  catch{return path;}
}
export const hasRouteChangedWaiver=text=>hasUserTrailer(text,/^Route-Changed:[ \t]*(.+)$/i);
const convKey=id=>createHash('sha256').update(String(id)).digest('hex');
const repoConvKey=(id,key)=>convKey(JSON.stringify([id,key]));
const file=home=>join(home,'execution-route.json');
export async function listRouteRepositories(home){
  const state=await readJson(file(home),{});
  return Object.values(state.repos??{}).map(r=>r.repoPath).filter(Boolean);
}
async function load(p){
  const state=await readJson(p,{version:2,repos:{},byConversation:{}});
  if(state.version===2)return state;
  // Upgrade previous worktree-root keys under the same lock as all readers and writers.
  const repos={};for(const [old,r] of Object.entries(state.repos).sort((a,b)=>a[1].decidedAt-b[1].decidedAt)){
    const key=r.repoPath?await resolveRepoIdentity(r.repoPath):old;repos[key]=r;
    for(const link of Object.values(state.byConversation))if(link.repoKey===old&&link.routeId===r.routeId)link.repoKey=key;
  }
  state.version=2;state.repos=repos;await atomicJson(p,state);return state;
}
function removeRepo(state,key){
  delete state.repos[key];
  for(const [id,link] of Object.entries(state.byConversation))if(link.repoKey===key)delete state.byConversation[id];
}
function oldest(table){return Object.keys(table).sort((a,b)=>table[a].decidedAt-table[b].decidedAt).slice(0,-64);}
function normalizeBatches(batches){
  if(batches==null)return null;
  if(!Array.isArray(batches)||batches.length<1||batches.length>20)throw Error('批次数量须为 1–20');
  let activated=false;const ids=new Set();
  return Array.from(batches,b=>{
    if(typeof b?.id!=='string'||!b.id.trim()||b.id.length>64||!VALID_ROUTES.includes(b.mode)||
      (b.status!==undefined&&!['active','pending','done'].includes(b.status)))throw Error('无效的执行批次');
    const id=b.id.trim();if(ids.has(id))throw Error('重复的批次标识：'+id);ids.add(id);
    const status=b.status==='done'?'done':activated?'pending':'active';if(status==='active')activated=true;
    return {id,mode:b.mode,status};
  });
}
function linkFor(repoKey,{routeId,mode,decidedAt,expiresAt}){return {repoKey,routeId,mode,decidedAt,expiresAt};}
export async function recordExecutionRoute(home,{repoPath,conversationId='default',mode,builderAgent=null,builderModel=null,batchId=null,batches=null,note='',decidedBy,now=Date.now(),ttlMs=DEFAULT_TTL_MS}){
  const [repoTop,key]=await Promise.all([resolveGitTop(repoPath),resolveRepoIdentity(repoPath)]),p=file(home);
  return withLock(p+'.lock',async()=>{
    const state=await load(p);
    const old=liveRoute(state,key,now);
    const prior=old?.mode==='formation'?{previousRouteId:old.routeId}:{};
    if(prior.previousRouteId)state.audit=[...(state.audit??[]),{action:mode==='clear'?'clear':'replace',repoKey:key,...prior,decidedBy:decidedBy??'mcp_declared',at:now}].slice(-64);
    if(mode==='clear'){
      removeRepo(state,key);
      await atomicJson(p,state);return {cleared:true,repoPath:repoTop,...prior};
    }
    batches=normalizeBatches(batches);const active=batches?.find(b=>b.status==='active');
    if(active){if(mode!==undefined&&mode!==active.mode)throw Error('顶层路由与活动批次冲突');mode=active.mode;batchId=active.id;}
    if(!VALID_ROUTES.includes(mode))throw Error('无效的执行路由');
    const record={routeId:randomUUID(),repoPath:repoTop,conversationId,mode,builderAgent,builderModel,batchId,batches,...prior,decidedBy:decidedBy??'mcp_declared',decidedAt:now,expiresAt:now+ttlMs,note:String(note||'').slice(0,200)};
    state.repos[key]=record;
    const conversationKey=convKey(conversationId);
    state.byConversation[repoConvKey(conversationId,key)]={...linkFor(key,record),conversationKey};
    for(const stale of oldest(state.repos))removeRepo(state,stale);
    for(const stale of oldest(state.byConversation))delete state.byConversation[stale];
    await atomicJson(p,state);return redactData(record);
  });
}
function liveRoute(state,key,now){
  const route=state.repos[key];return route&&now<=route.expiresAt?route:null;
}
function advance(state,key,route,now){
  const current=route.batches?.find(b=>b.status==='active')??route.batches?.find(b=>b.status==='pending');
  if(current)current.status='done';
  const next=route.batches?.find(b=>b.status==='pending');
  if(!next){removeRepo(state,key);return null;}
  next.status='active';delete route.pendingCommit;delete route.pendingWorktree;
  Object.assign(route,{mode:next.mode,batchId:next.id,decidedAt:now,expiresAt:now+DEFAULT_TTL_MS});
  for(const [id,link] of Object.entries(state.byConversation))if(link.repoKey===key&&link.routeId===route.routeId)state.byConversation[id]={...link,...linkFor(key,route)};
  return route;
}
// The shared repository key identifies the policy; only the committing worktree's HEAD commit & tree witness completion.
async function reconcile(state,key,now,worktree,currentBaseTreeHash,currentBaseCommit){
  let route=liveRoute(state,key,now);const pending=route?.pendingCommit;
  if(!pending)return {route,changed:false};
  const owner=route.pendingWorktree??route.repoPath;
  const sameOwner=Boolean(worktree&&canonicalRepoKey(worktree)===canonicalRepoKey(owner));
  const headCommit=sameOwner&&currentBaseCommit!==undefined?currentBaseCommit:await revParse(owner,'--verify','HEAD').catch(()=>null);
  const headTree=(sameOwner&&currentBaseTreeHash?currentBaseTreeHash:null)??await revParse(owner,'--verify','HEAD^{tree}').catch(()=>null);
  if(!headCommit||!headTree||headCommit===pending.baseCommit||headTree!==pending.treeHash)return {route,changed:false};
  return {route:advance(state,key,route,now),changed:true};
}
export async function readExecutionRoute(home,{repoPath,conversationId,now=Date.now(),currentBaseTreeHash,currentBaseCommit}={}){
  const explicit=repoPath!=null,key=explicit?await resolveRepoIdentity(repoPath):null,p=file(home);
  return withLock(p+'.lock',async()=>{
    const state=await load(p);
    const id=conversationId==null?null:convKey(conversationId);
    const links=explicit||id==null?[]:Object.entries(state.byConversation)
      .filter(([k,l])=>(l.conversationKey===id||k===id)&&liveRoute(state,l.repoKey,now)?.routeId===l.routeId&&now<=l.expiresAt)
      .map(([,l])=>l.repoKey);
    // 同一会话可登记多个仓库；有歧义时须明确项目。
    const selected=key??(new Set(links).size===1?links[0]:null);
    if(selected==null)return null;
    const {route,changed}=await reconcile(state,selected,now,repoPath??state.repos[selected]?.repoPath,currentBaseTreeHash,currentBaseCommit);
    if(changed)await atomicJson(p,state);return redactData(route);
  });
}
// Keep the decision (including the absence of a route), evidence check, and pending marker in one transaction.
export async function checkRouteForCommit(home,{repoPath,baseCommit=null,baseTreeHash,treeHash,now},check){
  const key=await resolveRepoIdentity(repoPath,{strictGit:true}),p=file(home);
  return withLock(p+'.lock',async()=>{
    const state=await load(p),{route,changed}=await reconcile(state,key,now,repoPath,baseTreeHash,baseCommit);
    if(route?.pendingWorktree&&canonicalRepoKey(route.pendingWorktree)!==canonicalRepoKey(repoPath))
      return {allow:false,message:'另一工作树的提交仍待核销；请先完成该提交或用 route_decide 重新拍板。'};
    const result=await check(route);
    if(result.allow&&route){route.pendingCommit={baseCommit,baseTreeHash,treeHash,at:now};route.pendingWorktree=repoPath;}
    if(changed||(result.allow&&route))await atomicJson(p,state);
    return result;
  });
}
export async function completeActiveBatch(home,{repoPath,now=Date.now(),expectedRoute,beforeAdvance}){
  const key=await resolveRepoIdentity(repoPath),p=file(home);
  return withLock(p+'.lock',async()=>{
    const state=await load(p),route=liveRoute(state,key,now);
    if(!route||(expectedRoute&&(route.routeId!==expectedRoute.routeId||route.batchId!==expectedRoute.batchId||route.decidedAt!==expectedRoute.decidedAt)))return {advanced:false};
    if(beforeAdvance)await beforeAdvance();const next=advance(state,key,route,now);
    await atomicJson(p,state);return {advanced:true,next:redactData(next)};
  });
}
