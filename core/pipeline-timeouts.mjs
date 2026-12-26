import {setTimeout as schedule,clearTimeout as unschedule} from 'node:timers';

export const pipelineClock={now:Date.now,setTimeout:schedule,clearTimeout:unschedule};
export const timeoutDefaults={queueMs:60000,runMs:3600000,connectionMs:120000};

export function positiveTimeout(ms,name){
  if(!Number.isSafeInteger(ms)||ms<1||ms>2147483647)
    throw new RangeError(name+' 必须是 1 到 2147483647 的整数毫秒数');
}

const labels={queue:'排队超时',run:'运行超时',review_wait:'审查等待超时',connection:'连接超时'};
export class PipelineTimeout extends Error {
  constructor(category,{id,phase,jobId,limitMs,operation,recovery}={}){
    const location=[id&&'运行 '+id,phase&&'阶段 '+phase,operation,jobId&&'任务 '+jobId].filter(Boolean).join('，');
    super(labels[category]+(location?'（'+location+'）':'')+(limitMs?'，限时 '+limitMs+' 毫秒':'')+
      (recovery?'，'+recovery:''));
    this.timeout={category,id,phase,jobId,limitMs,operation};
  }
}

export function connectionTimedOut(value){
  if(value?.timeout?.category==='connection')return true;
  const causes=[value,value?.error,value?.cause,value?.error?.cause];
  return causes.some(e=>e?.timedOut===true||/^(408|504)$/.test(String(e?.status??e?.statusCode??e?.httpStatus))||
    /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|ERR_CONNECT_TIMEOUT|UND_ERR_CONNECT_TIMEOUT|RpcTimeout|TimeoutError|timed[ _-]?out|timeout)\b|连接超时/i
      .test([typeof e==='string'?e:'',e?.code,e?.name,e?.message].join(' ')));
}

// Wrap transport waits only. The caller awaits its own writes and lock release.
export async function waitForTransport(call,{clock=pipelineClock,deadline=Infinity,timeout,signal}){
  signal?.throwIfAborted();
  const remaining=deadline-clock.now();
  if(remaining<=0)throw timeout();
  const controller=new AbortController();
  const active=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
  const interrupted=Promise.withResolvers();
  const onAbort=()=>interrupted.reject(active.reason);
  active.addEventListener('abort',onAbort,{once:true});
  let timer;
  try{
    if(timeout)timer=clock.setTimeout(()=>controller.abort(timeout()),remaining);
    const result=await Promise.race([Promise.resolve().then(()=>{
      active.throwIfAborted();
      return call(active);
    }),interrupted.promise]);
    active.throwIfAborted();
    if(clock.now()>=deadline)throw timeout();
    return result;
  }finally{
    active.removeEventListener('abort',onAbort);
    if(timeout)clock.clearTimeout(timer);
  }
}
