import {isDeepStrictEqual} from 'node:util';

function requireMatch(ok){
  if(!ok)throw Error('会话关联与桌面清单不一致');
}
function unique(list,id){
  const matches=list.filter(x=>x.id===id);
  requireMatch(matches.length===1);
  return matches[0];
}

// Run in the manager's metadata transaction. No management command, prompt,
// result, title, model selection or branch path crosses this interface.
export function attachSession(store,link){
  const {eventId,runId,threadId,projectId}=link;
  requireMatch(isDeepStrictEqual(link,{eventId,runId,threadId,projectId})&&
    typeof eventId==='string'&&/^[0-9a-f]{64}$/.test(eventId)&&
    [runId,threadId,projectId].every(v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v)));
  const verify=state=>{
    const inv=state.desktopInventory;
    requireMatch(state.mode==='live'&&inv?.complete===true);
    unique(inv.projects,projectId);
    const thread=unique(state.threads,threadId);
    requireMatch(unique(inv.threads,threadId).projectId===projectId&&thread.projectId===projectId&&
      thread.archived===false&&thread.missing===false);
    const prior=(state.warpLinks??[]).filter(row=>row.eventId===eventId);
    requireMatch(prior.length===0||(prior.length===1&&isDeepStrictEqual(prior[0],link)));
    return prior.length===1;
  };
  if(verify(store.state))return {status:'already_applied'};
  store.metadataTransaction(state=>{
    requireMatch(!verify(state));
    (state.warpLinks??=[]).push({...link});
  });
  requireMatch(verify(store.state));
  return {status:'applied'};
}

// Called only by the optional manager's authenticated local route. The expiry
// is checked here too, so a late request cannot be applied after it expires.
export function receiveAssociation(store,envelope){
  const {expiresAt,...link}=envelope;
  requireMatch(process.env.WARP_SESSION_LINKS==='1'&&Number.isSafeInteger(expiresAt)&&Date.now()<expiresAt);
  const {status}=attachSession(store,link);
  return {status,eventId:link.eventId,runId:link.runId,threadId:link.threadId,projectId:link.projectId};
}
