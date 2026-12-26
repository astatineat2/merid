import {EXTERNAL_AGENTS,validateEffort,isEffortRejection,mergeEffortProbe,probeCallLimit} from './effort.mjs';
import {join} from 'node:path';
import {validateModel} from './workflow-engine.mjs';
import {tmpdir} from 'node:os';
import {atomicJson,readJson,withLock} from './task-store.mjs';
import {redact,redactData} from './redactor.mjs';

export {EXTERNAL_AGENTS,probeCallLimit};
// The dedicated agy echo is opt-in. Older clients still probe their three original agents.
export const PROBE_AGENTS=Object.freeze([...EXTERNAL_AGENTS,'gemini']);
export const CONNECTIVITY_TTL_MS=30*60*1000;
const missing='未安装或缺少所需子命令';
const bounded=value=>redact(value).slice(0,160);
const fresh=(entry,now,ttlMs)=>Number.isFinite(entry?.checkedAt)&&now-entry.checkedAt<=ttlMs;
const empty=()=>({checkedAt:null,ttlMs:CONNECTIVITY_TTL_MS,agents:{}});

export async function readConnectivity(home,{now=Date.now()}={}){
  const cached=await readJson(join(home,'connectivity.json'),empty());
  const ttlMs=cached.ttlMs??CONNECTIVITY_TTL_MS;
  return {...cached,ttlMs,agents:Object.fromEntries(Object.entries(cached.agents??{}).map(([name,e])=>[name,{...e,stale:!fresh(e,now,ttlMs)}]))};
}
// Derive stale flags and status against the same instant, including at the TTL boundary.
export async function readConnectivityStatus(home,health,{now=Date.now()}={}){
  const connectivity=await readConnectivity(home,{now});
  return {connectivity,agentAvailability:computeAgentAvailability({health,connectivity,now})};
}
function installed(agent,health){
  const h=health?.[agent==='gemini'?'agy':agent];
  if(!h)return null;
  if(agent==='gemini')return typeof h.available==='boolean'?h.available:null;
  return h.available!==false&&(agent!=='codex'||h.appServerAvailable!==false)&&(agent!=='dsh'||h.headlessAvailable!==false);
}
const state=(status,selectable,glyph,label,extra)=>({status,verified:status==='ok',autoDispatchEligible:status==='ok',selectable,glyph,label,latencyMs:null,reason:null,checkedAt:null,...extra});
export function computeAgentAvailability({health=null,connectivity=null,now=Date.now()}={}){
  const ttlMs=connectivity?.ttlMs??CONNECTIVITY_TTL_MS;
  const agents={host:state('ok',true,'●','本地',{latencyMs:null})};
  let connectedExternalCount=0,failedExternalCount=0,testedExternalCount=0;
  for(const agent of PROBE_AGENTS){
    const e=connectivity?.agents?.[agent],known=installed(agent,health),current=fresh(e,now,ttlMs)&&!(known===true&&e?.skippedUninstalled);
    if(current&&!e.skippedUninstalled)testedExternalCount++;
    if(known===false)agents[agent]=state('fail',false,'⊘','未安装',{reason:agent==='gemini'?'无法启动 agy，请检查 CLI 安装目录和版本':bounded(health[agent].error||missing),checkedAt:e?.checkedAt??null});
    else if(current&&agent==='claude'&&e.ok===true&&e.claudeMode==='background'&&!e.uncertain)
      agents[agent]=state('ok',true,'●','官方客户端',{claudeMode:'background',latencyMs:e.latencyMs??null,observedModel:e.observedModel??null,checkedAt:e.checkedAt,
        reason:'Claude Code 后台会话已收到正确回显。'+(e.printDenied?'此前 -p 返回 403，渠道仅允许官方 Claude Code 客户端。':'')});
    else if(current&&e.ok===true&&!e.uncertain)agents[agent]=state('ok',true,'●','已连通',{latencyMs:e.latencyMs??null,observedModel:e.observedModel??null,checkedAt:e.checkedAt});
    else if(current&&agent==='claude'&&e.ok===false&&/\b403\b/i.test(e.error||''))agents[agent]=state('fail',false,'⊘','渠道拒绝',{latencyMs:e.latencyMs??null,reason:bounded(e.error),checkedAt:e.checkedAt});
    else if(current&&e.ok===false)agents[agent]=state('fail',false,'⊘','未连接',{latencyMs:e.latencyMs??null,reason:bounded(e.error||'连通测试失败'),checkedAt:e.checkedAt});
    else agents[agent]=known?state('installed',true,'◐','已安装未实测'):state('untested',true,'○','未测试');
    if(known!==false&&fresh(e?.effortCheck,now,ttlMs))agents[agent].effortCheck=e.effortCheck;
    if(agents[agent].status==='ok')connectedExternalCount++;
    if(agents[agent].status==='fail')failedExternalCount++;
  }
  const g=agents.gemini;
  g.desktopInstalled=health?.agy?.desktopInstalled??null;
  g.cliAvailable=installed('gemini',health);
  g.cliVersion=health?.agy?.version??null;
  if(g.cliAvailable===false)g.label='CLI 不可用';
  else if(g.status==='installed')g.label=connectivity?.agents?.gemini?.checkedAt?'待复测':'模型未测';
  return {checkedAt:connectivity?.checkedAt??null,ttlMs,agents,connectedExternalCount,failedExternalCount,testedExternalCount,allExternalUnavailable:failedExternalCount===PROBE_AGENTS.length};
}

const scope='connectivity-probe';
const options={codex:{title:'连通测试（Codex）',mode:'ask',ephemeral:true},claude:{title:'连通测试（Claude）',readOnly:true},dsh:{title:'连通测试（DSH）',profile:'headless',permissionMode:'read-only'}};
// Check the container before any spread: arrays, strings and class instances are not model maps.
export function validateProbeModelMap(models={}){
  if(!models||typeof models!=='object'||![null,Object.prototype].includes(Object.getPrototypeOf(models))||
    !Reflect.ownKeys(models).every(agent=>EXTERNAL_AGENTS.includes(agent)))throw Object.assign(Error('无效的代理模型映射'),{status:400});
  return models;
}
function requestedModel(value){
  if(value==null||typeof value==='string'&&/^ *$/.test(value))return null;
  try{
    const model=validateModel(value).trim();
    if(redact(model)!==model||model.includes('[REDACTED]'))throw Error('无效模型名');
    return model==='auto'?null:model;
  }catch(e){throw Object.assign(e,{status:400});}
}
export async function probeOne(agent,adapter,timeoutMs,checkedAt,model,effort){
  const started=performance.now(),elapsed=()=>Math.round(performance.now()-started);
  let timer,jobId,timedOut=false,cancelled=false;
  // Get the job receipt first: only cancel this invocation once, even across overlapping probes.
  const cancel=()=>{if(!jobId||cancelled)return;cancelled=true;void Promise.resolve().then(()=>adapter?.cancel?.(scope,jobId)).catch(()=>{});};
  const timeout=()=>Error('连通测试超时');
  async function run(){
    let r=await adapter.run(scope,{...options[agent],...(effort?{effort}:{}),...(model?{model}:{}),...(agent==='claude'?{cwd:tmpdir()}:{}),prompt:'Reply with exactly: WARP-OK',slot:'probe',syncWaitSec:0});
    if(r?.status==='running'){
      jobId=r.jobId;
      if(timedOut){cancel();return;}
      if(jobId&&adapter.status)r=await adapter.status(scope,jobId,{waitSec:Math.max(0,timeoutMs-elapsed())/1000});
      if(r?.status==='running'){cancel();throw timeout();}
    }
    return r;
  }
  try{
    const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{timedOut=true;cancel();reject(timeout());},timeoutMs);});
    const r=await Promise.race([run(),deadline]);
    const reply=String(r?.answer??'').trim().replace(/^`+|`+$/g,'').trim();
    const baseOk=r?.status==='answered'&&!r.error&&!r.unknownSubmission&&/^WARP-OK$/i.test(reply);
    const effortMismatch=Boolean(effort)&&(r?.effortStatus==='rejected'||(Boolean(r?.observedEffort)&&r.observedEffort!==effort));
    const ok=baseOk&&!effortMismatch;
    const effortRejected=!ok&&(effortMismatch||isEffortRejection(effort,r?.error));
    const latencyMs=elapsed(),observedModel=r?.observedModel==null?null:bounded(r.observedModel);
    const error=ok?null:agent==='gemini'&&!r?.error?'Antigravity 未返回指定回显，无法确认模型连通':effortMismatch?bounded(`思考程度未生效：请求 ${effort}，实际 ${r?.observedEffort||'被拒绝'}`):bounded(r?.error||'连通测试失败');
    const baseProbe=baseOk&&effortMismatch?{ok:true,requestedEffort:null,effortRejected:false,latencyMs,observedModel,error:null,checkedAt}:undefined;
    return {ok,...(r?.unknownSubmission||r?.status==='cancelled'||r?.retryable===false?{uncertain:true}:{}),...(r?.claudeMode==='background'?{claudeMode:'background',...(r.printDenied?{printDenied:true}:{})}:{}),requestedEffort:effort||null,effortRejected,latencyMs,observedModel,error,checkedAt,...(baseProbe?{baseProbe}:{})};
  }catch(e){cancel();const m=e?.message||e||'连通测试失败';return {ok:false,requestedEffort:effort||null,effortRejected:isEffortRejection(effort,m),latencyMs:elapsed(),observedModel:null,error:bounded(m),checkedAt};}
  finally{clearTimeout(timer);}
}
export async function probeConnectivity({home,adapters,health=null,agents=EXTERNAL_AGENTS,models={},efforts={},timeoutMs,now=Date.now()}){
  if(!Array.isArray(agents)||!agents.length||[...agents].some(a=>!PROBE_AGENTS.includes(a)))throw Object.assign(Error('需要非空的外部代理列表'),{status:400});
  if(timeoutMs!==undefined&&(!Number.isFinite(timeoutMs)||timeoutMs<=0||timeoutMs>2147483647))throw Error('无效连通测试时限');
  const selected=Object.fromEntries(Object.entries(validateProbeModelMap(models)).map(([agent,value])=>[agent,requestedModel(value)]));
  const selectedEfforts={};
  try{
    for(const [agent,value] of Object.entries(validateProbeModelMap(efforts)))selectedEfforts[agent]=validateEffort(value,agent);
  }catch(e){throw Object.assign(Error('无效的代理 effort 映射：'+e.message),{status:400});}
  const uniqueAgents=[...new Set(agents)];
  const maxCalls=probeCallLimit({agents:uniqueAgents,efforts:selectedEfforts});
  let expectedCalls=0;
  const claimCall=()=>{if(expectedCalls>=maxCalls)return false;expectedCalls++;return true;};
  const results=Object.fromEntries(await Promise.all(uniqueAgents.map(async agent=>{
    const model=agent==='gemini'?'gemini-4-neon-low':selected[agent]??null;
    if(installed(agent,health)===false)return [agent,{requestedModel:model,ok:false,skippedUninstalled:true,latencyMs:0,error:missing,checkedAt:now}];
    if(!claimCall())return [agent,{requestedModel:model,ok:false,latencyMs:0,error:'连通测试调用次数已达声明上限',checkedAt:now}];
    const adapter=adapters?.[agent==='gemini'?'agy':agent],effort=selectedEfforts[agent]||'';
    const limit=timeoutMs??(agent==='gemini'?65000:25000);
    const r=await probeOne(agent,adapter,limit,now,model,effort);
    // A second Claude echo is only useful after an explicit level validation error.
    const bareAllowed=agent!=='claude'||(!r.claudeMode&&!r.uncertain&&
      /^(?:selected |requested )?(?:reasoning |thinking )?level (?:is )?(?:unavailable|unsupported|invalid)[.!]?$/i.test(r.error??''));
    if(bareAllowed&&effort&&!r.ok&&!r.effortRejected&&claimCall()){
      const base=await probeOne(agent,adapter,limit,now,model,'');
      return [agent,base.ok?{requestedModel:model,...r,baseProbe:base}:
        {requestedModel:model,...base,requestedEffort:effort,effortRejected:false,effortError:r.error}];
    }
    return [agent,{requestedModel:model,...r}];
  })));
  const path=join(home,'connectivity.json');
  const connectivity=await withLock(path+'.lock',async()=>{
    const prev=await readJson(path,empty()),merged={...prev.agents};
    for(const [name,e] of Object.entries(results))merged[name]=mergeEffortProbe(merged[name],e,now);
    const next={checkedAt:Math.max(prev.checkedAt??now,now),ttlMs:CONNECTIVITY_TTL_MS,agents:merged};
    await atomicJson(path,next);return next;
  });
  return redactData({checkedAt:now,ttlMs:CONNECTIVITY_TTL_MS,expectedCalls,maxCalls,results,availability:computeAgentAvailability({health,connectivity,now})});
}

export function resolveEffectiveLanes(workflow,availability){
  function resolve({agent,model,effort=''}){
    const entry=availability?.agents?.[agent],degraded=agent!=='host'&&entry?.status==='fail';
    return {effort:degraded?'':effort,effectiveAgent:degraded?'host':agent,effectiveModel:degraded?'auto':model,degraded,originalAgent:agent,originalModel:model,reason:degraded?bounded(entry.reason||'代理不可用'):null};
  }
  const lanes=Object.fromEntries(Object.entries(workflow.lanes).map(([key,lane])=>[key,resolve(lane)]));
  const review=resolve(workflow.delivery.review),anyDegraded=review.degraded||Object.values(lanes).some(l=>l.degraded),singleHostMode=Boolean(availability?.allExternalUnavailable);
  return {lanes,review,anyDegraded,singleHostMode,banner:singleHostMode?'单主控模式：外部探测代理均不可用，主控兼任不可用岗位。':anyDegraded?'部分代理不可用，对应岗位暂由主控兼任。':null};
}
