import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {realpath,stat} from 'node:fs/promises';
import {basename,isAbsolute,join} from 'node:path';
import {resolveRepoIdentity,resolveGitTop,listRouteRepositories,canonicalRepoKey} from './execution-route.mjs';
import {discoverCodexProjects} from './codex-projects.mjs';
import {workflowProjectCounts} from './workflow-run.mjs';
import {assertReviewRoles,normalizeWorkflow,validateWorkflowPolicy} from './workflow-engine.mjs';
import {atomicJson,readJson,withLock} from './task-store.mjs';
import {redactData} from './redactor.mjs';

const file=dir=>join(dir,'project-settings.json');
const table=dir=>readJson(file(dir),{});
export const projectStateHome=(home,key)=>key?join(home,'projects',createHash('sha256').update(key).digest('hex')):home;
// 拒绝 UNC 与设备路径（\\server\share、\\?\、//host），避免访问时连接外部 SMB 服务
export const localPath=p=>typeof p==='string'&&isAbsolute(p)&&!/^[\\/]{2}/.test(p)&&!/\p{Cc}/u.test(p);
export const optionalRepoPath=repoPath=>typeof repoPath==='string'&&!repoPath.trim()?undefined:repoPath;
export async function projectKey(repoPath,{strictGit=false}={}){
  if(repoPath==null)return null;
  if(!localPath(repoPath))throw Error('项目路径必须是有效的绝对路径');
  return resolveRepoIdentity(repoPath,{strictGit});
}

export async function inferProjectKey(...paths){
  for(const path of paths){
    if(!localPath(path))continue;
    const key=await projectKey(path,{strictGit:true}).catch(()=>null);
    if(key)return key;
  }
  return null;
}

export const projectOverrideSchema={type:'object',additionalProperties:false,properties:{
  workflow:{type:'object'},trustLevel:{enum:['L1','L2','L3']},maxReviewRounds:{type:'integer',minimum:1,maximum:5},
}};

function overrideSnapshot({workflow,trustLevel,maxReviewRounds}={}){
  return {
    ...(workflow&&Object.keys(workflow).length?{workflow}:{}),
    ...(trustLevel===undefined?{}:{trustLevel}),
    ...(maxReviewRounds===undefined?{}:{maxReviewRounds}),
  };
}

function effective(pipeline,settings){
  if(!settings)return pipeline;
  const {workflow,trustLevel,maxReviewRounds}=settings;
  const next={...pipeline,trustLevel:trustLevel??pipeline.trustLevel,maxReviewRounds:maxReviewRounds??pipeline.maxReviewRounds,
    workflow:normalizeWorkflow(workflow??{},pipeline.workflow)};
  validateWorkflowPolicy(next.trustLevel,next.maxReviewRounds);
  return next;
}
export async function projectPipeline(dir,base,key){
  if(!key)return base;
  const settings=(await table(dir))[key];
  return settings?{...base,projectSettingsSource:file(dir),workflowOverride:settings.workflow??{},projectOverride:overrideSnapshot(settings),pipeline:effective(base.pipeline,settings)}:{...base,projectOverride:{}};
}
export async function updateProjectWorkflow(dir,loadPipeline,{repoPath,workflow,trustLevel,maxReviewRounds,expectedOverride}){
  const key=await projectKey(repoPath,{strictGit:true});
  const root=await resolveGitTop(repoPath);
  return withLock(join(dir,'pipeline.lock'),async()=>{
    const rows=await table(dir), prior=Object.hasOwn(rows,key)?rows[key]:{};
    if(expectedOverride!==undefined&&!isDeepStrictEqual(overrideSnapshot(prior),expectedOverride)){
      throw Object.assign(new Error('项目设置已被其他窗口修改，请刷新后再保存'),{status:409});
    }
    const patch={...prior,repoPath:root};
    for(const [name,value] of Object.entries({workflow,trustLevel,maxReviewRounds})){
      if(value===null)delete patch[name];
      else if(value!==undefined)patch[name]=value;
    }
    const base=(await loadPipeline()).pipeline;
    effective(base,patch);
    const stored=redactData(patch),pipeline=effective(base,stored),path=file(dir);
    assertReviewRoles(pipeline.workflow);
    if(Object.keys(stored).length===1)delete rows[key];else rows[key]=stored;
    await atomicJson(path,rows);
    return {updated:true,path,pipeline,projectOverride:overrideSnapshot(stored)};
  });
}

const bindings=config=>Array.isArray(config.projectBindings)?config.projectBindings.filter(b=>localPath(b?.repoPath)):[];
export async function boundProject(config,repoPath){
  if(!localPath(repoPath))throw Error('需要已绑定宿主仓库的绝对路径');
  // 先按字符串与可信绑定匹配，命中后才访问绑定里的路径，不探测调用方给出的未授权路径
  const want=canonicalRepoKey(repoPath);
  let b=bindings(config).find(b=>canonicalRepoKey(b.repoPath)===want);
  if(!b){
    for(const item of bindings(config)){
      const real=await realpath(item.repoPath).catch(()=>null);
      if(real&&canonicalRepoKey(real)===want){b=item;break;}
    }
  }
  const key=b?await projectKey(b.repoPath,{strictGit:true}).catch(()=>null):null;
  if(key)return {...b,key};
  throw Error('仓库未在宿主配置中绑定');
}

export async function listProjects({config,configDir,home}){
  const known=new Map();
  const [overrides,runs,routeRepos,desktop]=await Promise.all([table(configDir),workflowProjectCounts(home),
    listRouteRepositories(home),discoverCodexProjects({home:config.telemetryHome})]);
  async function add(repoPath,activeRuns=0,allowFolder=false){
    if(!localPath(repoPath))return;
    // 桌面允许没有 Git 仓库的项目。仅列表使用工作流已有的目录标识，
    // 提交、项目级设置写入仍各自要求严格 Git 校验。
    const path=await realpath(repoPath).catch(()=>null);
    if(!localPath(path)||!await stat(path).then(s=>s.isDirectory(),()=>false))return;
    let gitKey;
    try{gitKey=await projectKey(path,{strictGit:true})}
    catch(error){
      // Only an explicit no-repository result permits folder fallback. Ignore
      // missing Git, ownership errors, invalid repositories and timeouts.
      if(!allowFolder||error.code!==128||!/^fatal: not a git repository \(or any (?:of the )?parent/i.test(error.stderr??''))return;
    }
    const key=gitKey??canonicalRepoKey(path);
    if(!known.has(key)){
      const repoRoot=!gitKey?path:
        basename(key)==='.git'?await realpath(join(key,'..')):await resolveGitTop(path);
      known.set(key,{repoPath:repoRoot,label:basename(repoRoot),activeRuns:0});
    }
    known.get(key).activeRuns+=activeRuns;
  }
  for(const b of bindings(config))await add(b.repoPath,0,true);
  for(const r of runs)await add(r.repoPath,r.activeRuns,true);
  for(const r of Object.values(overrides))await add(r.repoPath);
  for(const p of routeRepos)await add(p);
  for(const p of desktop.projects)if(p.exists)await add(p.path,0,true);
  return redactData({projects:[...known.values()].sort((a,b)=>a.repoPath.localeCompare(b.repoPath))});
}
