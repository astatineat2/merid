import {join} from 'node:path';
import {readJson,safeId} from '../core/task-store.mjs';
import {listWorkflowRuns,WORKFLOW_WINDOW} from '../core/workflow-run.mjs';
import {performanceKey,readObservation,observation} from '../core/performance-evidence.mjs';
import {summarizePerformance} from '../core/model-performance.mjs';
import {projectKey} from '../core/project-settings.mjs';
import {readPerformanceCharges} from '../core/budget-ledger.mjs';

function sample(run,step,charges,controls){
  // Never infer a model, successful verdict or first attempt from a preset,
  // private message, log string or a successful unrelated workflow node.
  const b=step.desktopBinding;
  const historical=b?.origin==='historical'&&b.promptVerified&&b.jobId===step.jobId;
  const seen=readObservation(step)??(historical?
    observation({jobId:b.jobId,agent:'codex_desktop',model:b.observedModel}):null);
  if(!seen||!seen.jobId)return;
  const a=step.assessment?.jobId===seen.jobId&&step.authoritativeSource==='master'?step.assessment:null;
  let outcome=null;
  if(a&&!historical&&run.status!=='cancelled'){
    if(step.status==='failed')outcome=a.failure;
    if(run.status==='succeeded'&&step.status==='succeeded'&&seen.answered&&!a.failure)outcome='accepted';
  }
  const duration=Number.isSafeInteger(step.startedAt)&&Number.isSafeInteger(seen.at)&&seen.at>=step.startedAt?
    seen.at-step.startedAt:null;
  const key=performanceKey(run.runId,step.nodeId,seen.originalJobId);
  const fees=charges.get(key)??(seen.estimate==null?[]:[
    {id:'adapter:'+seen.jobId,kind:'estimate',unit:'usd_micro',amount:seen.estimate}]);
  return {id:seen.jobId,taskType:step.nodeId,difficulty:a?.difficulty,channel:seen.channel,model:seen.model,
    effort:seen.effort,outcome,reworkCount:a?.reworkCount,manualIntervention:controls['module:'+step.nodeId]?.takenOver?true:a?.manualIntervention,
    durationMs:duration,charges:fees};
}

export async function projectPerformance(home,repoPath){
  const key=await projectKey(repoPath);
  if(!key)throw Error('Project required for performance statistics');
  const runs=await listWorkflowRuns(home,{projectKey:key});
  const closed=runs.filter(r=>['succeeded','failed','degraded','cancelled'].includes(r.status));
  const charges=readPerformanceCharges(home,key);
  const rows=[];
  let missingReceipts=0;
  for(const run of closed){
    const controls=await readJson(join(home,'workflow-runs',safeId(run.runId)+'.controls.json'),{});
    for(const step of run.steps){
      if(step.dynamic||!step.jobId)continue;
      const row=sample(run,step,charges,controls);
      if(row)rows.push(row);else missingReceipts++;
    }
  }
  const minSamples=5;
  return {scope:'project',runLimit:WORKFLOW_WINDOW,runs:runs.length,closedRuns:closed.length,
    missingReceipts,minSamples,...summarizePerformance(rows,{minSamples})};
}
