import {watch} from 'node:fs';
import {join} from 'node:path';
import {redact} from './redactor.mjs';
import {charge} from './review-control.mjs';

export function compact(run){
  const step=run.steps.find(s=>s.nodeId===run.activeNodeId)??run.steps.findLast(s=>s.status!=='skipped'&&s.status!=='pending');
  return {runId:run.runId,version:run.version,status:run.status,nodeId:step?.nodeId,
    jobId:step?.jobId,agent:step?.actualAgent??step?.agent,model:step?.observedModel??null,
    conclusion:redact(String(run.summary||step?.summary||step?.error||'')).slice(0,240),
    billing:step?.roleReceipt?.billing??charge(step?.observation??step),evidence:'workflow-runs/'+run.runId+'.json'};
}
// Subscribe before the initial read. Filesystem events may be lost or duplicated.
export async function delta(home,read,waitMs=15000,subscribe=watch){
  let watcher,wake,dirty=false,queries=0;
  const signal=()=>{dirty=true;wake?.()};
  try{
    try{watcher=subscribe(join(home,'workflow-runs'),signal);watcher.on('error',signal)}catch{}
    const until=Date.now()+Math.min(30000,Math.max(0,waitMs));
    do{
      dirty=false;
      const result=await read();queries++;
      if(result.changed||!result.activeRunId||Date.now()>=until){
        const {run,...state}=result;
        return {...state,queries,...(run?{delta:compact(run)}:{})};
      }
      await new Promise(resolve=>{
        const timer=setTimeout(resolve,Math.max(0,Math.min(5000,until-Date.now())));
        wake=()=>{clearTimeout(timer);resolve()};
        if(dirty)wake();
      });
      wake=null;
      await new Promise(resolve=>setTimeout(resolve,60));
    }while(true);
  }finally{watcher?.close()}
}
