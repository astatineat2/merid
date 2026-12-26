import {createHash} from 'node:crypto';
import {lstat,mkdir,realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename,dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {stateHome} from '../adapters/adapter-contract.mjs';
import {isLegacyHub} from './legacy-worktrees.mjs';

export function defaultWorkspaceRoot(config={},userHome=homedir()) {
  return config.workspaceRoot || join(stateHome(config,userHome),'warp');
}
export const safeComponent = name => String(name ?? '').toLowerCase().replace(/[^a-z0-9_-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,40) || 'default';
export const repoSlug = path => safeComponent(basename((path || '').replaceAll('\\','/')));
function repoFolderKey(repoPath,slug){
  if(!repoPath||typeof repoPath!=='string'||!repoPath.trim())return slug;
  const norm=resolve(repoPath).replaceAll('\\','/').replace(/\/+$/,'');
  const key=process.platform==='win32'?norm.toLowerCase():norm;
  const hash=createHash('sha256').update(key).digest('hex').slice(0,8);
  return `${slug.slice(0,31)}-${hash}`;
}
export function resolveWorkspaceLayout({repoPath,workspaceRoot,config}={}) {
  workspaceRoot=resolve(workspaceRoot || defaultWorkspaceRoot(config));
  const slug=repoSlug(repoPath), base=join(workspaceRoot,repoFolderKey(repoPath,slug));
  const codexSlotsDir=join(base,'codex','worktrees'), claudeSlotsDir=join(base,'claude','worktrees');
  return {workspaceRoot,slug,base,codexHub:join(base,'codex','agy-hub'),codexSlotsDir,
    claudeDir:join(base,'claude','agy-'+slug),claudeSlotsDir,dshDir:join(base,'dsh','agy-'+slug),
    archiveDir(agent){if(!['codex','claude','dsh','antigravity'].includes(agent))throw Error('Unknown archive agent');return join(base,agent,'archive');},
    slotPath(agent,project,index){if(!['claude','codex'].includes(agent)||!Number.isSafeInteger(index)||index<1)throw Error('Invalid slot');
      return join(agent==='codex'?codexSlotsDir:claudeSlotsDir,`agy-${safeComponent(project??slug)}-w${index}`);}};
}
async function ensureRootSafe(absRoot){
  if(isLegacyHub(absRoot))throw Error('Protected legacy hub path');
  const missing=[];
  let cur=absRoot;
  for(;;){
    const st=await lstat(cur).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
    if(st){
      if(st.isSymbolicLink()||!st.isDirectory())throw Error('Workspace ancestor must not be a symbolic link');
      break;
    }
    const parent=dirname(cur);
    if(parent===cur)throw Error('Workspace root ancestor missing');
    missing.unshift(cur);
    cur=parent;
  }
  const actualBase=await realpath(cur);
  if(isLegacyHub(actualBase))throw Error('Workspace ancestor resolves to protected legacy hub');
  for(const dir of missing){
    if(isLegacyHub(dir))throw Error('Protected legacy hub path');
    await mkdir(dir).catch(e=>{if(e.code!=='EEXIST')throw e;});
    const st=await lstat(dir);
    if(st.isSymbolicLink()||!st.isDirectory())throw Error('Workspace root must not be a symbolic link');
    const actualDir=await realpath(dir);
    if(isLegacyHub(actualDir))throw Error('Workspace root resolves to protected legacy hub');
  }
  const actualRoot=await realpath(absRoot);
  if(isLegacyHub(actualRoot))throw Error('Workspace root resolves to protected legacy hub');
  return actualRoot;
}
export async function ensureSafeDir(rootDir,targetDir){
  const absRoot=resolve(rootDir), absTarget=resolve(targetDir);
  if(isLegacyHub(absRoot)||isLegacyHub(absTarget))throw Error('Protected legacy hub path');
  let rel=relative(absRoot,absTarget);
  if(rel.startsWith('..')||isAbsolute(rel)){
    const existingRoot=await realpath(absRoot).catch(()=>null);
    if(existingRoot)rel=relative(existingRoot,absTarget);
  }
  if(rel.startsWith('..')||isAbsolute(rel))throw Error('Target directory escapes workspace root');
  const actualRoot=await ensureRootSafe(absRoot);
  let cur=actualRoot;
  for(const seg of rel.split(/[\\/]/).filter(Boolean)){
    cur=join(cur,seg);
    if(isLegacyHub(cur))throw Error('Target segment hits protected legacy hub');
    let st=await lstat(cur).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
    if(!st){
      await mkdir(cur).catch(e=>{if(e.code!=='EEXIST')throw e;});
      st=await lstat(cur);
    }
    if(st.isSymbolicLink()||!st.isDirectory())throw Error('Unsafe symlink or non-directory in workspace path');
    const actualCur=await realpath(cur);
    const check=relative(actualRoot,actualCur);
    if(isLegacyHub(actualCur)||check.startsWith('..')||isAbsolute(check))throw Error('Workspace directory redirects outside root');
    cur=actualCur;
  }
  return cur;
}
export async function ensureDir(dir,rootDir=null){
  if(rootDir)return ensureSafeDir(rootDir,dir);
  await mkdir(dir,{recursive:true});return dir;
}
