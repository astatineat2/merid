import {createHash} from 'node:crypto';
import {redact} from './redactor.mjs';

export const assessmentSchema={type:'object',additionalProperties:false,properties:{
  difficulty:{enum:['easy','medium','hard']},reworkCount:{type:'integer',minimum:0},
  manualIntervention:{type:'boolean'},failure:{enum:['timeout','rejected']}
}};

export function performanceKey(runId,nodeId,jobId){
  if([runId,nodeId,jobId].every(v=>typeof v==='string'&&v.trim()))
    return createHash('sha256').update(JSON.stringify([runId,nodeId,jobId])).digest('hex');
}

const label=s=>typeof s==='string'&&s!=='auto'&&/^[\p{L}\p{N}_.:/@+-]{1,128}$/u.test(s)&&redact(s)===s?s:null;
export function observation({jobId,agent,model,effort,costUsd,answered,at,originalJobId=jobId}){
  const amount=Number.isFinite(costUsd)&&costUsd>=0?Math.round(costUsd*1e6):null;
  return {jobId,originalJobId,channel:label(agent),model:label(model),effort:label(effort),answered:answered===true,at,
    estimate:Number.isSafeInteger(amount)?amount:null};
}

// Compatibility for previously verified host receipts. Only the host path
// compared the configured effort with the actual turn before saving the binding.
export function readObservation(step){
  if(step.observation?.jobId&&step.observation.jobId===step.jobId)return step.observation;
  const b=step.desktopBinding;
  if(b?.origin==='host'&&b.jobId===step.jobId&&b.promptVerified&&b.status==='answered')
    return observation({jobId:b.jobId,agent:'codex_desktop',model:b.observedModel,effort:step.configuredEffort,
      answered:true,at:step.finishedAt});
}

export function assessStep(step,{assessment,source,status,jobId,summary}){
  const seen=readObservation(step);
  if(source!=='master'||!seen||!jobId||jobId!==seen.jobId||step.authoritativeSource!=='adapter'||
    !['degraded','succeeded','failed'].includes(step.status)||typeof summary!=='string'||!summary.trim()||
    !assessment||typeof assessment!=='object'||Array.isArray(assessment)||
    Object.keys(assessment).some(k=>!Object.hasOwn(assessmentSchema.properties,k)))
    throw Error('Invalid performance assessment or missing receipt');
  const {difficulty,reworkCount,manualIntervention,failure}=assessment;
  if((difficulty!==undefined&&!assessmentSchema.properties.difficulty.enum.includes(difficulty))||
    (reworkCount!==undefined&&(!Number.isSafeInteger(reworkCount)||reworkCount<0))||
    (manualIntervention!==undefined&&typeof manualIntervention!=='boolean')||
    !(status==='succeeded'&&failure===undefined&&seen.answered&&step.status!=='failed'||
      status==='failed'&&assessmentSchema.properties.failure.enum.includes(failure)&&
        (failure!=='timeout'||step.status==='failed'&&!seen.answered)))
    throw Error('Inconsistent performance assessment');
  step.observation=seen;
  step.assessment={...assessment,jobId};
}
