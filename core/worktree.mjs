import {execFile} from 'node:child_process';
import {realpath,lstat} from 'node:fs/promises';
import {join,resolve,dirname,basename,relative,isAbsolute} from 'node:path';
import {canonicalPath} from './pipeline-engine.mjs';
import {isLegacyHub} from './legacy-worktrees.mjs';
import {atomicJson,readJson,withLock} from './task-store.mjs';
// A caller may run from a Git hook. Never let its repository/index override -C.
export function worktreeGit(cwd,args){
  const env={...process.env};
  for(const key of ['GIT_DIR','GIT_WORK_TREE','GIT_COMMON_DIR','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY','GIT_ALTERNATE_OBJECT_DIRECTORIES','GIT_NAMESPACE'])delete env[key];
  return new Promise((ok,no)=>execFile('git',['-C',cwd,...args],{env,windowsHide:true,maxBuffer:16*1024*1024},(e,out)=>e?no(e):ok(out)));
}
const git=worktreeGit;
export function verifyOwnership(paths,{owned_paths=[],forbidden_paths=[]}){
  const allow=owned_paths.map(canonicalPath),deny=forbidden_paths.map(canonicalPath);
  const within=(p,root)=>p===root||p.startsWith(root+'/');
  const violations=paths.filter(file=>{const p=canonicalPath(file);return !allow.some(a=>within(p,a))||deny.some(d=>within(p,d));});
  return {ok:!violations.length,violations};
}
export async function diff_stat(path){
  const stat=await git(path,['diff','--stat','HEAD','--']);
  const tracked=await git(path,['diff','--no-renames','--name-only','-z','HEAD','--']);
  const untracked=await git(path,['ls-files','--others','--exclude-standard','-z','--']);
  return {stat,paths:[...new Set((tracked+untracked).split('\0').filter(Boolean))]};
}
const marker=async path=>join((await git(path,['rev-parse','--absolute-git-dir'])).trim(),'batch1-worktree.json');
export async function createWorktree({repo,path,branch=null,ref='HEAD',pooled=false,leaseId=null}){
  if(!ref||ref.startsWith('-'))throw Error('Invalid ref');repo=await realpath(repo);const target=resolve(path);if(!basename(target))throw Error('Invalid worktree root');
  path=join(await realpath(dirname(target)),basename(target));
  try{await lstat(path);throw Error('Worktree target already exists');}catch(e){if(e.code!=='ENOENT')throw e;}
  if(branch)await git(repo,['check-ref-format','--branch',branch]);
  const base=(await git(repo,['rev-parse','--verify',ref+'^{commit}'])).trim();
  await git(repo,['worktree','add',...(branch?['-b',branch]:['--detach']),'--',path,base]);
  const descriptor={repo,path:await realpath(path),branch,base,...(pooled?{pooled:true}:{}),...(leaseId?{leaseId}:{}),handedOffToDesktop:false}; await atomicJson(await marker(path),descriptor); return descriptor;
}
export async function worktreeMarker(path){return readJson(await marker(path));}
export async function registered(desc){
  const path=await realpath(desc.path),repo=await realpath(desc.repo);const admin=await marker(path);
  const common=(await git(repo,['rev-parse','--path-format=absolute','--git-common-dir'])).trim();
  const rel=relative(join(common,'worktrees'),dirname(admin));if(!rel||rel.startsWith('..')||isAbsolute(rel)||/[\\/]/.test(rel))throw Error('Not a linked worktree of this repository');
  const record=await readJson(admin);if(!record||record.path!==path||record.repo!==repo)throw Error('Not a managed worktree');return {admin,record};
}
export async function handoffToDesktop(desc){const {admin}=await registered(desc);
  await withLock(admin+'.lock',async()=>{
    const {record}=await registered(desc);
    if(record.pooled&&(!desc.leaseId||desc.leaseId!==record.leaseId))throw Error('Pooled worktree lease mismatch');
    await git(record.repo,['worktree','lock','--reason','handedOffToDesktop','--',record.path]);
    await atomicJson(admin,{...record,handedOffToDesktop:true});
  });}
export async function cleanupWorktree(desc){
  if(desc.handedOffToDesktop)throw Error('Desktop handoff protected');const {admin,record}=await registered(desc);
  const actualAdmin=await realpath(dirname(admin));
  const common=await realpath((await git(record.repo,['rev-parse','--path-format=absolute','--git-common-dir'])).trim());
  if(isLegacyHub(record.path)||isLegacyHub(record.repo)||isLegacyHub(actualAdmin)||isLegacyHub(common))throw Error('Legacy hub protected');
  if(record.handedOffToDesktop)throw Error('Desktop handoff protected');
  if(record.pooled)throw Error('Pooled worktree retained');
  const head=(await git(record.path,['rev-parse','HEAD'])).trim();await git(record.repo,['merge-base','--is-ancestor',head,'HEAD']);
  if((await git(record.path,['status','--porcelain','--untracked-files=all','--ignored'])).length)throw Error('Dirty worktree retained');
  await git(record.repo,['worktree','remove','--',record.path]);return true;
}
