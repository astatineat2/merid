import {createHash} from 'node:crypto';
export function taskId(scopeId,requestKey,targetId){
  const keys=[scopeId,requestKey,targetId];
  if(keys.some(k=>typeof k!=='string'||!k.trim()||k.includes('\0'))) throw Error('Invalid task key');
  return createHash('sha256').update(keys.join('\0')).digest('hex');
}
const edges={queued:{begin:'sending',failure:'failed'},sending:{ack:'submitted',rejected:'failed',disconnect:'unknownSubmission'},
  unknownSubmission:{reconcile:'submitted'},submitted:{observe:'running',finish:'answered',block:'blocked',empty:'noResult',notExecuted:'notExecuted',failure:'failed'},
  running:{finish:'answered',block:'blocked',empty:'noResult',failure:'failed'}};
export function transition(task,event){
  const next=edges[task.status]?.[event]; if(typeof next!=='string') throw Error(`Illegal ${task.status} -> ${event}`);
  return {...task,status:next,workObserved:task.workObserved===true||event==='observe'};
}
// Pass a freshly read thread snapshot and the indexed successor; missing evidence fails closed.
export function validateRetry(task,{requestKey,successorId,latestTurnId,busy,needsInput}={}){
  const checks=[['newRequest',typeof requestKey==='string'&&requestKey.trim()&&![task.requestKey,task.originKey].includes(requestKey)],
    ['noSuccessor',successorId===null],['retryableTerminal',['failed','blocked','noResult','notExecuted'].includes(task.status)&&task.retryable!==false],
    ['noWork',task.workObserved===false],['sameTurn',!!task.turnId&&latestTurnId===task.turnId],['idle',busy===false&&needsInput===false]];
  const failedGates=checks.filter(([,ok])=>!ok).map(([id])=>id); return {ok:!failedGates.length,failedGates};
}
