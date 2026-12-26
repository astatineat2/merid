const scopedActions=new Set([
  'state','update_workflow','workflow_dry_run','workflow_run_poll','workflow_run_list','workflow_run_get',
  'active_jobs_poll','failover_status','failover_decide','failover_restore_primary',
  'workflow_notices','workflow_notice_update',
  'quick_review','quick_review_latest','history_query','git_hook_status','install_git_hook','route_check','handoff_publish','handoff_claim','handoff_complete',
]);
const storageKey='warp_console_project';
export const projectArgs=(action,params,repoPath)=>repoPath&&scopedActions.has(action)&&!Object.hasOwn(params,'repoPath')?{...params,repoPath}:params;
export const handoffCardArgs=(action,card,actor,repoPath)=>projectArgs(action,{cardId:card.id,actor},card.projectKnown===false?'':repoPath);

export function refreshCleanSettings(flow,state,scoped,version){
  if(version===flow.getSettingsVersion()&&!flow.isDirty()&&!flow.isSaving())flow.setSettings(state,scoped,false);
}

export function rememberProject(repoPath,storage){
  try{
    storage??=globalThis.localStorage;
    if(repoPath)storage.setItem(storageKey,repoPath);
    else storage.removeItem(storageKey);
  }catch{/* 内嵌宿主禁用存储时仅保留当前页选择 */}
}
export function restoreProject(projects,storage){
  try{
    storage??=globalThis.localStorage;
    const saved=storage.getItem(storageKey);
    if(projects.some(p=>p.repoPath===saved))return saved;
    if(saved)rememberProject('',storage);
  }catch{/* 无法读取存储时使用全局 */}
  return '';
}

export function consoleShortcut(e,dirty){
  if(e.defaultPrevented||e.isComposing||e.keyCode===229||e.altKey||e.shiftKey)return null;
  if(e.key==='Escape')return 'close';
  if(!(e.ctrlKey||e.metaKey))return null;
  const key=e.key.toLowerCase();
  return key==='k'?'project':key==='s'&&dirty?'save':null;
}

const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function applyChanges(before,after,prior){
  if(same(before,after))return prior;
  if(!before||typeof before!=='object'||Array.isArray(before))return after;
  const patch={...prior};
  for(const key of Object.keys(before))if(!Object.hasOwn(after,key))delete patch[key];
  for(const [key,value] of Object.entries(after)){
    if(!same(before[key],value))patch[key]=applyChanges(before[key],value,patch[key]);
  }
  return patch;
}
export function projectSettingsPatch(before,after,workflowOverride){
  const params={};
  for(const key of ['trustLevel','maxReviewRounds'])if(before[key]!==after[key])params[key]=after[key];
  if(!same(before.workflow,after.workflow)){
    const workflow=applyChanges(before.workflow,after.workflow,workflowOverride);
    // 切换预设本身会改拓扑，需保留草稿显示的拓扑，即使个别开关值没变。
    if(before.workflow.activePreset!==after.workflow.activePreset){
      for(const key of ['extraAdvisorMode','stepsEnabled'])if(Object.hasOwn(after.workflow,key))workflow[key]=after.workflow[key];
    }
    params.workflow=workflow;
  }
  return params;
}
