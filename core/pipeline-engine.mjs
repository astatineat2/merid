import {compilePrompt} from './prompt-compiler.mjs';
import {redactData} from './redactor.mjs';

// Ownership entries are literal repository-relative files or directory prefixes, never globs.
export function canonicalPath(path){
  if(typeof path!=='string'||!path)throw Error('Empty ownership path');
  const p=path.replaceAll('\\','/').replace(/\/$/,'').toLowerCase();
  if(p.split('/').some(s=>!s||s==='.'||s==='..'||/[\x00-\x1f<>:"|?*]|[. ]$/.test(s)||/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/.test(s))) throw Error(`Unsafe ownership path: ${path}`);
  return p;
}
const overlaps=(a,b)=>a===b||a.startsWith(b+'/')||b.startsWith(a+'/');
export function validateOwnership(stages){
  const owners=[];for(const stage of stages){const deny=(stage.forbidden_paths??[]).map(canonicalPath);
    for(const path of (stage.owned_paths??[]).map(canonicalPath)){
      if(deny.some(x=>overlaps(x,path))||owners.some(([p,agent])=>agent!==stage.agent&&overlaps(p,path)))throw Error(`Ownership conflict: ${path}`);
      owners.push([path,stage.agent]);
    }
  }return true;
}
export function foldStages(stages){
  if(!Array.isArray(stages)||stages.length<2||stages.length>6)throw Error('Pipeline requires 2–6 stages');
  validateOwnership(stages);const groups=[];
  for(const stage of stages){if(!stage.agent||!stage.slot)throw Error('Missing agent or slot');
    if(groups.at(-1)?.agent!==stage.agent)groups.push({agent:stage.agent,stages:[]});groups.at(-1).stages.push(stage);
  }return groups;
}
// Hooks are the transport boundary. No adapter is imported; dispatch once per folded group.
// A rejected review requires explicit rework and review hooks (no automatic group replay).
export async function runPipeline({stages,ir,maxReviewRounds=2,trustLevel='L2',configDir,userRework=false,hostAgent=null},
  {execute,compile=compilePrompt,handoff,rework,review,approve}={}){
  const groups=foldStages(stages), trace=[];let rounds=0,previous=null,propose=userRework;
  if(!['L1','L2','L3'].includes(trustLevel)||!Number.isInteger(maxReviewRounds)||maxReviewRounds<1)throw Error('Invalid pipeline policy');
  const end=(status,detail={})=>({status,trace,reviewRounds:rounds,proposal:propose?'Save one guard test for this correction?':null,...detail});
  for(let i=0;i<groups.length;i++){
    const group=redactData(groups[i]);if(trustLevel==='L1'&&(!approve||!await approve(group)))return end('needsInput');
    let prompt=null;const safe=redactData(ir);let compileIR=safe;
    if(i){const card=redactData({goal:safe.goal,decisions_and_rejections:previous?.decisions_and_rejections??safe.rejected??[],anchors:previous?.anchors??[],blockers:previous?.blockers??[],next_action:group.stages.map(s=>s.slot).join(' → ')});
      // Never dispatch to a different worker if the host cannot record the handoff.
      if(!handoff)return end('needsInput',{reason:'handoff_unavailable'});
      await handoff(card,{from:groups[i-1].agent,to:group.agent});
      compileIR={...safe,context:{context:safe.context??'',card}};
    }
    if(i>0 || (hostAgent && group.agent!==hostAgent)){
      prompt=(await compile({agent:group.agent,slot:group.stages[0].slot,configDir,ir:compileIR})).prompt;
    }
    let result=await execute({...group,ir:safe,prompt});trace.push({agent:group.agent,slots:group.stages.map(s=>s.slot)});
    if(result?.status==='unavailable')return end('stop_and_ask',{agent:group.agent});
    while(result?.status==='rejected'){
      rounds++; if(rounds>=2)propose=true;if(rounds>=maxReviewRounds)return end('review_limit');
      if(!rework||!review)return end('needsInput');const fix=await rework(redactData(result),group);
      if(fix?.status!=='completed')return end(fix?.status==='unavailable'?'stop_and_ask':'needsInput');
      result=await review(redactData(fix),group);
    }
    if(result?.status!=='completed')return end(result?.status==='unavailable'?'stop_and_ask':'needsInput');previous=result;
  }return end('completed');
}
