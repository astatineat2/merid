import {validateRecommendation} from './model-recommendation.mjs';
import {homedir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {lstat,realpath} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {prepareDirectory,directoryIdentity} from '../core/native-project.mjs';
import {atomicJson,readJson,withLock} from '../core/task-store.mjs';
import {isInsideWarpWorker} from '../core/worker-guard.mjs';
import {listWorkflowRuns} from '../core/workflow-run.mjs';
import {localPath,projectKey} from '../core/project-settings.mjs';
import {canonicalRepoKey,resolveGitTop} from '../core/execution-route.mjs';
import {redactData} from '../core/redactor.mjs';

// Only the host selects the creation root. Existing paths are never created
// from a free-form path supplied by the console.
const same=(a,b)=>canonicalRepoKey(a)===canonicalRepoKey(b);
const digest=s=>createHash('sha256').update(s).digest('hex');
async function noSymlinkDir(target){
  let cur=resolve(target);
  for(;;){
    const st=await lstat(cur);
    if(st.isSymbolicLink()||!st.isDirectory())return false;
    const parent=dirname(cur);
    if(parent===cur)return true;
    cur=parent;
  }
}
async function rootFor(rt,create){
  const configured=rt.config?.desktopProjectRoot;
  const root=configured??join(homedir(),'经纬项目');
  if(!localPath(root)||redactData(root)!==root)throw Error('需要本机的项目根目录');
  if(!create)return root;
  if(!configured)await prepareDirectory(homedir(),'经纬项目');
  const real=await realpath(root);
  if(!(await noSymlinkDir(root))||(process.platform!=='win32'&&!same(real,root)))throw Error('项目根目录不能是链接');
  return real;
}

export async function projectDraft(rt,a){
  const {repoPath,conversationId,draftAction:op}=a;
  if(!localPath(repoPath)||typeof conversationId!=='string'||!conversationId.trim()||conversationId.length>256)
    throw Error('请选择来源项目并填写宿主会话');
  if(redactData(conversationId)!==conversationId||redactData(repoPath)!==repoPath)throw Error('无法安全显示项目或会话');
  if(a.id!==undefined&&(typeof a.id!=='string'||a.id.length>64)||
     a.previewId!==undefined&&(typeof a.previewId!=='string'||!/^[a-f0-9]{64}$/.test(a.previewId)))
    throw Error('无效待办或预览编号');
  if(await isInsideWarpWorker(rt.home))throw Error('工作线程不能管理桌面待办');
  const source=await directoryIdentity(repoPath);
  const file=join(rt.home,'desktop-drafts',digest(JSON.stringify([source,conversationId]))+'.json');
  const root=await rootFor(rt,false);
  return withLock(file+'.lock',async()=>{
    const row=await readJson(file);
    const present=row&&row.status!=='cancelled';
    const persist=async next=>{await atomicJson(file,next);return {draft:next,root}};
    if(op==='get')return {root,draft:present?row:null};
    if(op==='prepare'){
      if(present)throw Error('本会话已有待办，请先恢复或取消');
      const {goal,visibility,trustLevel,recommendation,folderName}=a;
      if(typeof goal!=='string'||!goal.trim()||Buffer.byteLength(goal)>65536||
         !['desktop','hybrid'].includes(visibility)||trustLevel!==undefined&&!['L1','L2','L3'].includes(trustLevel)||
         (recommendation!==undefined&&(!recommendation||typeof recommendation!=='object'||Array.isArray(recommendation))))
        throw Error('请检查目标、可见性与自主权');
      if(recommendation!==undefined)validateRecommendation(recommendation);
      if(folderName!==undefined&&(typeof folderName!=='string'||folderName.length>255))
        throw Error('无效的文件夹名称');
      if(redactData(goal)!==goal||redactData(folderName)!==folderName)throw Error('请移除目标中的敏感内容后再保存');
      let folder;
      if(folderName===undefined)folder={path:await realpath(repoPath),created:false};
      else{
        const parent=await rootFor(rt,true);
        // A newly created child must not silently inherit a parent Git project.
        const top=await resolveGitTop(parent);
        if(!same(top,parent)||await lstat(join(parent,'.git')).then(()=>true,e=>{
          if(e.code!=='ENOENT')throw e;
          return false;
        }))throw Error('请将项目根目录设在 Git 仓库外');
        folder=await prepareDirectory(parent,folderName);
      }
      const identity=await directoryIdentity(folder.path);
      if(!same(await resolveGitTop(folder.path),folder.path))throw Error('请使用独立项目目录，不能使用仓库子目录');
      return persist({id:randomUUID(),schema:1,status:'waiting',...folder,identity,goal,visibility,trustLevel,recommendation});
    }
    if(!present||row.schema!==1||row.id!==a.id)throw Error('待办已变化，请重新读取');
    if(op==='cancel'){
      if(row.status==='registering')throw Error('登记结果待核实，请先恢复待办');
      await atomicJson(file,{id:row.id,status:'cancelled',closedAt:Date.now()});
      return {draft:null,root};
    }
    if(op==='release'&&(row.status!=='registering'||!row.checkedAt||a.acknowledged!==true||
       !a.previewId||a.previewId!==row.previewId))throw Error('请先刷新登记并确认已核对运行历史');
    if(!['refresh','confirm','release'].includes(op))throw Error('未知待办操作');
    if(row.status==='started')return {draft:row,root};
    const workflow=fields=>rt.callTool('agent_orchestrate',{action:'workflow_run',conversationId,repoPath:row.path,...fields});
    const finish=run=>persist({...row,status:'started',projectId:run.execution.desktopProjectId,runId:run.runId});
    if(row.status==='registering'){
      // Use the original project key, even if the target has since moved.
      const runs=row.registrationKey
        ?await listWorkflowRuns(rt.home,{conversationId,projectKey:row.registrationKey})
        :(await workflow({runAction:'list'})).runs;
      const found=runs.find(r=>r.execution?.previewId===row.previewId&&r.execution.desktopProjectId===row.projectId&&
        !row.previous.includes(r.runId));
      if(found)return finish(found);
      if(op!=='release'){
        const checked=op==='refresh'?{...row,checkedAt:Date.now()}:row;
        return {...await persist(checked),reason:op==='refresh'?'no_receipt':'registration_unknown'};
      }
      // Only dismiss this draft. Preserve the unresolved intent before freeing
      // its slot; never cancel a run or call start while reconciling.
      const releasedAt=Date.now();
      await atomicJson(join(rt.home,'desktop-drafts','unresolved',row.id+'.json'),{
        ...row,status:'unresolved',releasedAt,source,conversationHash:digest(conversationId)
      });
      await atomicJson(file,{id:row.id,status:'cancelled',closedAt:releasedAt});
      return {draft:null,root,reason:'released'};
    }
    if(row.identity!==await directoryIdentity(row.path)||!same(await realpath(row.path),row.path)||
       !same(await resolveGitTop(row.path),row.path))throw Error('目录身份已变更，请取消待办后重新确认');
    const match=await rt.callTool('codex_desktop',{action:'project_link',projectPath:row.path});
    if(match.status!=='linked')return {...await persist({...row,previewId:null,projectId:null}),reason:match.status};
    const args={goal:row.goal,visibility:row.visibility,desktopProjectId:match.projectId,
      ...(row.trustLevel?{trustLevel:row.trustLevel}:{}),...(row.recommendation?{recommendation:row.recommendation}:{})};
    const {preview}=await workflow({...args,runAction:'preview'});
    if(!preview?.placements.some(p=>p.location==='desktop')||preview.desktopIdentity?.project!==row.identity)
      throw Error('当前设置没有匹配的桌面节点，请重新核对');
    if(op==='refresh'||!a.previewId||a.previewId!==preview.id||a.previewId!==row.previewId){
      const ready={...row,previewId:preview.id,projectId:match.projectId};
      return {...await persist(ready),preview,reason:op==='refresh'?'ready':'preview_changed'};
    }
    const {runs}=await workflow({runAction:'list'});
    if(runs.some(r=>['running','blocked'].includes(r.status)))throw Error('目标已有活动运行，请先核对原运行');
    const previous=runs.filter(r=>r.execution?.previewId===preview.id).map(r=>r.runId);
    // Persist the intent first. A lost reply is reconciled by preview id, never resent.
    const registrationKey=await projectKey(row.path);
    await persist({...row,status:'registering',registrationKey,previous,previewId:preview.id,projectId:match.projectId});
    const result=await workflow({...args,runAction:'start',previewId:preview.id,confirmation:'confirmed'});
    if(result.status==='started'&&result.run?.execution?.previewId===preview.id&&
      result.run.execution.desktopProjectId===match.projectId&&!previous.includes(result.run.runId))return finish(result.run);
    if(['confirmation_required','blocked'].includes(result.status))await persist(row);
    throw Error('登记未完成，请重新核对待办和项目');
  });
}
