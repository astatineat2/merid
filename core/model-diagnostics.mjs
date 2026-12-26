import {join} from 'node:path';
import {atomicJson,readJson,withLock} from './task-store.mjs';
import {isSafeModelId,isConcreteModelId,discoverModelCatalog,LIVE_TTL_MS} from './model-discovery.mjs';
import {probeOne,EXTERNAL_AGENTS,CONNECTIVITY_TTL_MS} from './agent-availability.mjs';

const agents=[...EXTERNAL_AGENTS,'gemini'];
const fail=(message,status=400)=>{throw Object.assign(Error(message),{status})};
const safeId=id=>typeof id==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:+/-]{0,79}$/.test(id)&&!/:\/\/|^www\.|\.(com|net|org|io|ai|cn)(\/|$)|^(ak|pk|rk)-|bearer|[a-z0-9_]{32,}/i.test(id)&&isSafeModelId(id);
const concrete=(agent,id)=>EXTERNAL_AGENTS.includes(agent)&&safeId(id)&&isConcreteModelId(agent,id);
const validTime=(at,now)=>Number.isSafeInteger(at)&&at>0&&at<=now;
function file(home,agent,kind){
  if(!agents.includes(agent))fail('未知代理');
  return join(home,`model-${kind}-${agent}.json`);
}
function snapshot(data,now){
  if(!validTime(data?.capturedAt,now)||!Array.isArray(data.modelIds)||!data.modelIds.length||data.modelIds.length>500||!data.modelIds.every(safeId))fail('请提供有效的采集时间和 1–500 个模型 ID');
  return {capturedAt:data.capturedAt,modelIds:[...new Set(data.modelIds)]};
}
export async function importProviderModels(home,data){
  const path=file(home,data.agent,'provider'),next=snapshot(data,Date.now());
  return withLock(path+'.lock',async()=>{
    let previous;
    try{previous=await readJson(path)}catch(error){if(!(error instanceof SyntaxError))throw error}

    if(previous?.capturedAt>next.capturedAt)fail('已有较新的供应商目录，未覆盖',409);
    await atomicJson(path,next);
    return {count:next.modelIds.length,capturedAt:next.capturedAt};
  });
}
// Keep targeted tests out of connectivity.json: a single model must never demote its entire agent.

function publicProbe(row,agent,now){
  if(!concrete(agent,row?.requestedModel)||!validTime(row.checkedAt,now))return null;
  const observedModel=safeId(row.observedModel)?row.observedModel:null;
  const status=row.ok!==true?'failure':!observedModel?'unknown':observedModel===row.requestedModel?'match':'mismatch';
  return {requestedModel:row.requestedModel,observedModel,status,checkedAt:row.checkedAt,
    stale:now-row.checkedAt>CONNECTIVITY_TTL_MS,latencyMs:Number.isFinite(row.latencyMs)?row.latencyMs:null,
    reason:status==='failure'?(row.timeout===true?'测试超时，执行结果未确认':'未收到预期回复'):null};
}
export async function testOneModel({home,adapters},{agent,model,acknowledged}){
  if(acknowledged!==true||!concrete(agent,model))fail('仅可确认测试一个具体型号');
  if(typeof adapters?.[agent]?.run!=='function')fail('当前宿主未连接该代理',409);
  const path=file(home,agent,'probes');
  // Different desktop and browser workers share this lock; never queue a second paid test.
  let completed;
  return withLock(path+'.running',async()=>{
    const result=await probeOne(agent,adapters[agent],25000,Date.now(),model,'');
    const row={requestedModel:model,observedModel:safeId(result.observedModel)?result.observedModel:null,ok:result.ok===true,
      latencyMs:result.latencyMs,checkedAt:Date.now(),timeout:/超时|timeout|timed out/i.test(result.error??'')};
    const probe=publicProbe(row,agent,row.checkedAt);completed=probe;
    try{
      await withLock(path+'.lock',async()=>{
        const prior=await readJson(path,[]);
        if(!Array.isArray(prior))throw Error('invalid probe cache');
        const rows=prior.filter(p=>p?.requestedModel!==model&&publicProbe(p,agent,Date.now()));
        await atomicJson(path,[row,...rows.slice(0,99)]);
      });
      return {probe,saved:true};
    }catch{return {probe,saved:false}}
  },{waitMs:0}).catch(error=>{
    if(completed)return {probe:completed,saved:false};
    if(error.message?.startsWith('Lock busy:'))fail('该代理正在测试，请等待结果',409);
    throw error;
  });
}
export async function modelDiagnostics(rt,{agent}){
  const providerPath=file(rt.home,agent,'provider'),probePath=file(rt.home,agent,'probes');
  const errors=[];
  const [catalog,source,history]=await Promise.all([
    discoverModelCatalog({stateHome:rt.home,telemetryHome:rt.config?.telemetryHome,refresh:false,diagnosticAgent:agent}),
    readJson(providerPath).catch(()=>{errors.push('供应商快照读取失败');return null}),
    readJson(probePath,[]).catch(()=>{errors.push('测试记录读取失败');return []})]);
  const now=Date.now(),byId=new Map();
  const ensure=id=>{
    if(!byId.has(id))byId.set(id,{id,sources:[],lastCall:null,lastProbe:null,canProbe:concrete(agent,id)&&typeof rt.adapters?.[agent]?.run==='function'});
    return byId.get(id);
  };
  for(const item of catalog.agents[agent]?.entries??[]){
    const entry=ensure(item.id);entry.sources=[...(item.sources??[item.source])];entry.lastCall=item.lastCall??null;
  }
  for(const [id,call] of catalog.recentCalls??[]){
    const entry=ensure(id);
    if(!entry.lastCall||call.at>entry.lastCall.at)entry.lastCall=call;
  }
  let provider=null;
  if(source!==null){
    try{
      const {modelIds,capturedAt}=snapshot(source,now);
      provider={capturedAt,count:modelIds.length,stale:now-capturedAt>LIVE_TTL_MS};
      for(const id of modelIds)ensure(id).sources.push('provider');
    }catch{errors.push('供应商快照格式无效')}
  }
  if(!Array.isArray(history))errors.push('测试记录格式无效');
  else for(const item of history.slice(0,100)){
    const probe=publicProbe(item,agent,now);if(!probe)continue;
    const entry=ensure(probe.requestedModel);
    if(!entry.lastProbe||probe.checkedAt>entry.lastProbe.checkedAt)entry.lastProbe=probe;
  }
  return {agent,entries:[...byId.values()],provider,errors,refreshedAt:catalog.refreshedAt,cliAt:agent==='codex'?catalog.cliAt??null:null};
}
