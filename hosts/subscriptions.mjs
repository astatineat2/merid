import {poolWarnings,usageNotice} from '../core/usage-warnings.mjs';
import {SubscriptionPools} from '../core/subscription-pools.mjs';

export function withPools(home,fn){
  const pools=new SubscriptionPools(home);
  try{return fn(pools)}finally{pools.close()}
}
const check=(condition,message)=>{if(!condition)throw Error(message)};
function field(data,path){
  check(typeof path==='string'&&/^[\w-]+(?:\.[\w-]+)*$/.test(path),'字段映射无效');
  return path.split('.').reduce((v,k)=>v!=null&&Object.hasOwn(v,k)?v[k]:undefined,data);
}
// Endpoints and identity mappings come from local host settings only. No user
// prompts, headers, login state, cookies or query parameters leave the host.
async function customSnapshot(pool,source,signal,request){
  const url=new URL(source.url);
  check(url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash&&
    url.origin===source.officialOrigin,'需要本地核准的官方用量地址');
  const response=await request(url,{signal,redirect:'error',credentials:'omit',cache:'no-store',headers:{accept:'application/json'}});
  check(response.ok&&/application\/(?:[\w.+-]+\+)?json\b/i.test(response.headers.get('content-type')),'需要机器可读的用量接口');
  let size=0;const chunks=[];
  for await(const chunk of response.body){
    size+=chunk.length;check(size<=262144,'用量响应过大');chunks.push(chunk);
  }
  const data=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  for(const key of ['account','scope','plan']){
    const value=field(data,source.fields[key]);
    check(typeof value==='string'&&(key==='plan'?value.toLowerCase():value)===pool[key],'返回的额度归属不符');
  }
  const windows=source.windows.map(w=>({name:w.name,unit:w.unit,direction:w.direction,
    value:field(data,w.value),limit:w.limit?field(data,w.limit):null,resetAt:w.resetAt?field(data,w.resetAt):null}));
  return {source:'custom',capturedAt:field(data,source.fields.capturedAt),windows};
}
async function builtinSnapshot(rt,pool){
  check(pool.provider==='codex'&&pool.account==='current'&&pool.scope==='local'&&pool.channels.includes('codex'),
    '该账户未接入内置额度查询');
  const capturedAt=Date.now();
  const {rateLimits:limits}=await rt.adapters.codex.quota({fresh:true});
  check(limits?.planType?.toLowerCase()===pool.plan,'无法确认本机套餐');
  const windows=[limits.primary,limits.secondary].filter(Boolean).map(w=>{
    check(Number.isSafeInteger(w.windowDurationMins)&&w.windowDurationMins>0,'缺少用量周期');
    return {name:`${w.windowDurationMins}min`,unit:'%',direction:'used',limit:100,value:w.usedPercent,
      resetAt:w.resetsAt==null?null:w.resetsAt*1000};
  });
  return {source:'builtin',capturedAt,windows};
}
export async function refreshPool(rt,pool,source,{request=fetch,timeout=8000}={}){
  let timer;
  const controller=new AbortController();
  try{
    const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('timeout'))},timeout)});
    const result=await Promise.race([deadline,source==='builtin'?builtinSnapshot(rt,pool):
      customSnapshot(pool,rt.config?.quotaSources?.[pool.id],controller.signal,request)]);
    check(result.windows.length&&result.windows.every(w=>Number.isFinite(w.value)&&w.value>=0&&w.unit&&
      (w.direction==='remaining'||w.direction==='used'&&Number.isFinite(w.limit))), '额度字段不完整');
    return withPools(rt.home,p=>p.update(pool.id,result));
  }catch{
    const failed=withPools(rt.home,p=>p.failed(pool.id));
    await usageNotice(rt.home,{poolId:pool.id,code:'query_failed',revision:failed.failedAt});
    return failed;
  }finally{clearTimeout(timer)}
}
export function registerSubscriptionOperations(rt,post){
  const read=()=>withPools(rt.home,p=>p.list());
  const confirm=a=>check(a.acknowledged===true,'需要确认订阅操作');
  post('subscription_list',[],()=>({pools:read().map(pool=>({...pool,warnings:poolWarnings(pool),
    customConfigured:Boolean(rt.config?.quotaSources?.[pool.id]),
    builtinSupported:pool.provider==='codex'&&pool.account==='current'&&pool.scope==='local'&&pool.channels.includes('codex'),
  }))}));
  post('subscription_save',['pool','acknowledged'],a=>{confirm(a);return withPools(rt.home,p=>p.save(a.pool))});
  post('subscription_update',['id','snapshot','acknowledged'],a=>{
    confirm(a);return withPools(rt.home,p=>p.update(a.id,{...a.snapshot,source:'manual'}));
  });
  post('subscription_refresh',['id','method','acknowledged'],a=>{
    confirm(a);const pool=read().find(p=>p.id===a.id);
    check(pool&&['builtin','custom'].includes(a.method),'额度池或来源无效');
    return refreshPool(rt,pool,a.method);
  });
  post('subscription_finish',['id','requestId','acknowledged'],a=>{
    confirm(a);return withPools(rt.home,p=>p.finish(a.id,a.requestId));
  });
}
