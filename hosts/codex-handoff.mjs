import {lstat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {deliverGoal} from '../adapters/codex-goal-handoff.mjs';

function requireValid(value){
  if(!value)throw Error('无效的本地联动设置或目标');
}
function keys(obj,names){
  requireValid(obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).every(k=>names.includes(k)));
}
export function parseLinks(value){
  keys(value,['goal','session']);
  const links={};
  if(Object.hasOwn(value,'goal')){
    keys(value.goal,['createdAt']);
    const {createdAt}=value.goal;
    requireValid(typeof createdAt==='string'&&Number.isFinite(Date.parse(createdAt))&&new Date(createdAt).toISOString()===createdAt);
    links.goal={createdAt};
  }
  if(Object.hasOwn(value,'session')){
    keys(value.session,['projectId']);
    const {projectId}=value.session;
    requireValid(typeof projectId==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(projectId));
    links.session={projectId};
  }
  return links;
}

// Fixed compatible SDKs only. Never import code from a packet or a project.
// No live daemon is started, stopped or taken over. A busy manager keeps its lock.
// Only a missing entry point permits fallback. A broken SDK must not cause
// a second version to touch the same record.
export async function loadGoalSdk(){
  for(const version of ['0.8.0-alpha.2','0.7.0-alpha.2','0.6.0-alpha.3']){
    const file=join(homedir(),'.codex','plugins','cache','goal-assistant-local','goal-assistant',version,'src','goal-ledger.mjs');
    const info=await lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e;});
    if(!info)continue;
    requireValid(info.isFile());
    const sdk=await import(pathToFileURL(file).href);
    requireValid(typeof sdk.readGoal==='function'&&typeof sdk.updateGoal==='function');
    return sdk;
  }
  throw Error('未安装兼容的目标推进助手');
}
const localPlugins={
  goal:loadGoalSdk,
  session:async envelope=>{
    const file=join(import.meta.dirname,'../optional/session-manager-0.3.5/src/runtime.mjs');
    const info=await lstat(file).catch(error=>{if(error.code!=='ENOENT')throw error});
    if(!info?.isFile())return {status:'unavailable',reason:'session_manager_not_installed'};
    const {connect}=await import(pathToFileURL(file).href);
    const client=await connect(true);
    return client.request('warp-link',envelope);
  }
};

function active(packet){
  const now=Date.now();
  requireValid(now>=packet.issuedAt&&now<packet.expiresAt);
}
async function writeGoal(plugin,args,pin){
  const sdk=await plugin();
  const ledger={
    readGoal:async input=>{
      const view=await sdk.readGoal(input);
      requireValid(view.record.createdAt===pin.createdAt);
      return view;
    },
    updateGoal:input=>{
      active(args.packet);
      return sdk.updateGoal(input);
    }
  };
  return deliverGoal(ledger,args);
}

export async function deliverLinks({links,targets,done,projectRoot,sessionId,packet,decision,plugins=localPlugins}){
  const result={};
  const wanted=name=>targets.includes(name)&&Object.hasOwn(links,name);
  if(wanted('goal')){
    if(done.goal)result.goal=done.goal;
    else try{
      active(packet);
      result.goal=await writeGoal(plugins.goal,{projectRoot,sessionId,packet,decision},links.goal);
    }catch{result.goal={status:'unconfirmed'}}
  }
  if(wanted('session')){
    if(done.session)result.session=done.session;
    else{
      try{
        active(packet);
        const link={eventId:packet.eventId,runId:packet.runId,threadId:sessionId,projectId:links.session.projectId};
        const ack=await plugins.session({...link,expiresAt:packet.expiresAt});
        if(ack?.status==='unavailable'&&plugins===localPlugins)return {...result,session:ack};
        requireValid(['applied','already_applied'].includes(ack?.status)&&isDeepStrictEqual(ack,{...link,status:ack.status}));
        result.session={status:ack.status};
      }catch{result.session={status:'unconfirmed'}}
    }
  }
  return result;
}
