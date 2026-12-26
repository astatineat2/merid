import {mkdir, realpath, stat, lstat} from 'node:fs/promises';
import {basename, isAbsolute, join, normalize, relative, sep} from 'node:path';
import {withLock} from './task-store.mjs';
import {createHash} from 'node:crypto';

const key = p => process.platform === 'win32' ? normalize(p).toLowerCase() : normalize(p);
function absolute(p) {
  if (typeof p !== 'string' || !isAbsolute(p) || p.includes('\0')) throw Error('Absolute project path required');
  return normalize(p);
}
async function directory(p) {
  const path = await realpath(absolute(p));
  if (!(await stat(path)).isDirectory()) throw Error('Project must be a directory');
  return path;
}
// Only the host supplies the allowed root. The caller supplies one direct child name.
export async function prepareDirectory(root, name) {
  if (typeof name !== 'string' || !name || /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) throw Error('Invalid project folder name');
  const parent = await directory(root), path = join(parent,name);
  if (relative(parent,path)!==name || name.includes(sep)) throw Error('Invalid project folder');
  let created = false;
  try { await mkdir(path); created = true; } catch(e) { if (e.code!=='EEXIST') throw e; }
  try {
    if (!(await lstat(path)).isDirectory() || key(await directory(path))!==key(path)) throw Error('Existing target is not a plain directory');
  } catch(error) {
    // Never delete a path that may have been replaced between mkdir and lstat.
    throw Object.assign(error,{created,path});
  }
  return {path,created};
}

// A directory is never evidence that the receiving app registered a project.
export async function resolveNativeProject(adapter, {path,projectId,register=false,home}) {
  const canonical = await directory(path);
  const inspect = async () => {
    const projects = await adapter.listProjects();
    if (!Array.isArray(projects)) throw Error('Native project inventory unavailable');
    const matches = [], sameName = [], unavailable = [];
    for (const entry of projects) {
      if (!entry?.id || typeof entry.id!=='string' || !entry.path || !isAbsolute(entry.path)) continue;
      if (String(entry.label??'').toLowerCase()===basename(canonical).toLowerCase()) sameName.push(entry.id);
      let found;
      try { found=await directory(entry.path); } catch { unavailable.push(entry.id); continue; }
      if (key(found)===key(canonical)) matches.push(entry.id);
    }
    const ids=[...new Set(matches)];
    const info={path:canonical,agent:adapter.agent,unavailable,sameName:sameName.filter(id=>!ids.includes(id))};
    if (projectId && (!ids.includes(projectId) || projects.filter(p=>p?.id===projectId).length!==1)) return {...info,status:'project_mismatch'};
    if (ids.length>1) return {...info,status:'ambiguous',ids};
    if (ids.length) {
      const id=projectId || ids[0];
      if (projects.filter(p=>p?.id===id).length!==1) return {...info,status:'ambiguous',ids};
      return {...info,status:'linked',projectId:id};
    }
    return {...info,status:'registration_required',nextStep:adapter.manualStep};
  };
  if (!register || !adapter.register) return inspect();
  const id=createHash('sha256').update(JSON.stringify([adapter.agent,key(canonical)])).digest('hex');
  return withLock(join(home,'native-projects',id),async()=>{
    const current=await inspect();
    if(current.status!=='registration_required' || current.sameName.length || current.unavailable.length) return current;
    // The adapter must deduplicate by id. Re-read inventory even on a lost acknowledgement.
    try { await adapter.register({path:canonical,requestId:id}); } catch { /* resolved from inventory below */ }
    const checked=await inspect();
    return checked.status==='registration_required'?{...checked,status:'registration_unknown'}:checked;
  });
}

export async function verifyNativeThread(adapter, target) {
  if (!target.threadId || !target.projectId) throw Error('Thread and project IDs required');
  const linked=await resolveNativeProject(adapter,target);
  if(linked.status!=='linked')return linked;
  const ref=await adapter.locate(target.threadId);
  if (!ref || ref.id!==target.threadId || !ref.projectId) return {...linked,status:'thread_unverified'};
  if(ref.projectId!==linked.projectId) return {...linked,status:'thread_mismatch'};
  return {...linked,status:'verified',threadId:ref.id};
}

// The selection is bound to filesystem objects, not just the spelling of a path.
// Never place a marker inside the user's project.
export async function directoryIdentity(path) {
  const canonical=await directory(path);
  const s=await stat(canonical,{bigint:true});
  if(!s.isDirectory() || !s.ino)throw Error('无法核实项目目录身份，请重新选择');
  return createHash('sha256').update(JSON.stringify([key(canonical),String(s.dev),String(s.ino),String(s.birthtimeNs)])).digest('hex');
}
export async function desktopIdentity(repoPath,projectPath=repoPath){
  const repo=await directoryIdentity(repoPath);
  const project=repoPath===projectPath?repo:await directoryIdentity(projectPath);
  return {repo,project};
}
export async function verifyDesktopIdentity(expected,repoPath,projectPath=repoPath){
  if(!expected?.repo||!expected.project)throw Error('缺少目录身份，请重新确认工作流');
  const observed=await desktopIdentity(repoPath,projectPath);
  if(expected.repo!==observed.repo||expected.project!==observed.project)
    throw Error('项目目录已变更，请重新确认工作流');
}
