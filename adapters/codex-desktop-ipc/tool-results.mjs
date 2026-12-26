// Portable for an active controller with scoped tool callbacks. No filesystem or transport access.
export function desktopToolResult(name,result) {
  const invalid=()=>{throw Object.assign(Error('原生桌面回执缺失或格式不符'),{code:'INVALID_DESKTOP_RESULT'})};
  if(!result||result.isError||result.success===false)throw Error('原生桌面工具未成功返回');
  let data=result.structuredContent;
  if(data===undefined){
    const items=result.content;
    if(!Array.isArray(items)||items.length!==1||items[0]?.type!=='text'||items[0].truncated)invalid();
    try{data=JSON.parse(items[0].text)}catch{invalid()}
  }
  if(!data||typeof data!=='object'||Array.isArray(data)||data.error||data.isError||data.success===false)invalid();
  if(name==='list_projects'&&!Array.isArray(data.projects))invalid();
  if(name==='list_threads'&&!Array.isArray(data.threads))invalid();
  if(name==='read_thread'&&(!data.thread?.id||!Array.isArray(data.turns)))invalid();
  if(name==='create_thread'||name==='send_message_to_thread'){
    if(typeof data.threadId!=='string'||!data.threadId.trim()||
       (data.hostId!==undefined&&data.hostId!=='local')||
       (data.turnId!=null&&(typeof data.turnId!=='string'||!data.turnId.trim())))invalid();
  }
  return data;
}

export function desktopReadFailure(error) {
  const cause=error?.cause??error;
  if(cause?.name==='DesktopRpcError'&&cause.message==='Invalid app tool request')return 'rejected';
  return error?.code==='INVALID_DESKTOP_RESULT'?'invalid_response':'unavailable';
}

// Diagnostic only. Wiring is supplied by the local runtime, never by a status
// receipt. Even a fully wired controller must approve each operation separately.
export function desktopReadiness(status, wiring){
  const access=v=>['available','rejected','unavailable','invalid_response'].includes(v)?v:'unknown';
  const projectAccess=access(status?.projectAccess),historyAccess=access(status?.historyAccess);
  const host=status?.workflowHost;
  const binding=['live','unbound','unavailable'].includes(host?.binding)?host.binding:'unknown';
  const blockers=[];
  if(binding!=='live')blockers.push('host_not_live');
  if(projectAccess!=='available')blockers.push('project_read_unverified');
  if(historyAccess!=='available')blockers.push('history_read_unverified');
  if(!wiring)blockers.push('snapshot_only');
  else{
    if(wiring.authorize!==true)blockers.push('authorization_missing');
    if(wiring.executeIsolated!==true)blockers.push('isolated_executor_missing');
    if(binding==='live'){
      if(!wiring.readThread)blockers.push('thread_read_missing');
      if(host.createTool!==true)blockers.push('create_tool_missing');
      if(host.followUpTool!==true)blockers.push('follow_up_tool_missing');
    }
  }
  return {projectAccess,historyAccess,binding,blockers,dispatch:blockers.length?'blocked':'requires_approval'};
}

export async function desktopReadAccess(names,call) {
  // Probe each read independently. Never include project paths, titles or raw errors in health.
  async function check(name,args,key) {
    if(!names.includes(name))return 'unavailable';
    try {
      const data=await call(name,args);
      return Array.isArray(data?.[key])?'available':'invalid_response';
    } catch(error) {
      return desktopReadFailure(error);
    }
  }
  const [projectAccess,historyAccess]=await Promise.all([
    check('list_projects',{},'projects'),
    check('list_threads',{mode:'history',hostId:'local',limit:1},'threads'),
  ]);
  return {projectAccess,historyAccess,historyConnected:historyAccess==='available'};
}
