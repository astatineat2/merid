import {AGENT_EFFORT_SUPPORT,DEFAULT_CLAUDE_EFFORTS,DEFAULT_DSH_EFFORTS,EFFORT_LEVELS,normalizeEffortList} from './effort.mjs';
import {readFile, readdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {atomicJson, readJson, withLock} from './task-store.mjs';
import {redact, redactData} from './redactor.mjs';
import {MODEL_CATALOG, validateModel} from './workflow-engine.mjs';
import {buildModelFamilies,classifyModel} from './model-taxonomy.mjs';
import {readRecentModelCalls, catalogModels} from './cc-telemetry.mjs';
import {RunLedger} from './run-ledger.mjs';
import {readDshProfileModel} from '../adapters/dsh-headless.mjs';

export const LIVE_TTL_MS = 24 * 60 * 60 * 1000;
export const OBSERVED_TTL_MS = 10 * 60 * 1000;
const agents = ['codex','claude','dsh','gemini'];
const groups = {custom:'自定义型号', observed:'近期调用', live:'CLI 目录', config:'本机配置', catalog:'参考目录', builtin:'内置参考'};
const sourceGroups = {observed:'observed',cli:'live',cache:'live',config:'config',catalog:'catalog'};
const discoverySources = ['observed','live','config','catalog'];
const callWindow = 30 * LIVE_TTL_MS;
const claudeAliases = ['opus','sonnet','haiku'];
const cachePath = home => join(home,'model-catalog.json');
const list = value => Array.isArray(value) ? value : [];
const perAgent = fn => Object.fromEntries(agents.map(agent=>[agent,fn(agent)]));
const expired = (at, ttl, now) => !Number.isFinite(at) || now-at > ttl;

export function isSafeModelId(id) {
  try { validateModel(id); } catch { return false; }
  return redact(id) === id && !id.includes('[REDACTED]') &&
    !/^(?:sk-|ghp_|gho_|glpat-|AIza|xox[baprs]-|Bearer\s|eyJ[A-Za-z0-9_-]+\.)/i.test(id.trim()) &&
    !/(?:api[_-]?key|secret|password|access[_-]?token)/i.test(id);
}
export function isConcreteModelId(agent,id) {
  if(!isSafeModelId(id)) return false;
  const slug=id.trim();
  return !/^(?:auto|opus|sonnet|haiku|chat|reasoner)$/i.test(slug) && !classifyModel(agent,slug).alias;
}
function effortMeta(raw){const l=raw?.defaultReasoningEffort??raw?.default_reasoning_level??raw?.defaultEffort;return {efforts:normalizeEffortList(raw?.supportedReasoningEfforts??raw?.supported_reasoning_levels??raw?.efforts),defaultEffort:EFFORT_LEVELS.includes(l)?l:null};}
function candidate(id,label,raw) {
  if (!isSafeModelId(id)) return null;
  id=id.trim();
  return {...effortMeta(raw),id,label:isSafeModelId(label) ? label.trim() : id};
}
function safeAliasTargets(targets) {
  const claude = {};
  for (const alias of claudeAliases) {
    const id = targets?.claude?.[alias];
    if (isSafeModelId(id)) claude[alias] = id.trim();
  }
  return {claude};
}
function callModelId(id) {
  return isSafeModelId(id) && /^[a-z0-9][a-z0-9._-]*(?: +[a-z0-9][a-z0-9._-]*)*$/i.test(id.trim()) ? id.trim() : null;
}
function safeCall(call,now) {
  if (!Number.isFinite(call?.at) || call.at<now-callWindow || call.at>now ||
    !['success','failure','unknown'].includes(call.status) || !['cc-switch','ledger'].includes(call.source)) return null;
  const requestedModel=callModelId(call.requestedModel), observedModel=callModelId(call.observedModel);
  return requestedModel||observedModel ? {at:call.at,requestedModel,observedModel,status:call.status,source:call.source} : null;
}
function latestCall(calls,id,call) {
  const prev=calls.get(id);
  if (!prev || call.at>prev.at || (call.at===prev.at && call.source==='ledger')) calls.set(id,call);
}
function observationEvidence(verifiedModels,now) {
  return perAgent(agent=>list(verifiedModels?.[agent]).filter(pair=>
    Array.isArray(pair) && pair.length===2 && callModelId(pair[0])===pair[0] &&
    Number.isFinite(pair[1]) && pair[1]>=now-callWindow && pair[1]<=now));
}
function buildCatalog({customModels, entries, aliasTargets, refreshedAt, observedAt, cliAt, verifiedModels}, now) {
  aliasTargets = safeAliasTargets(aliasTargets);
  const custom = perAgent(a=>[...new Set(list(customModels?.[a]).filter(isSafeModelId).map(id=>id.trim()))].slice(-20));
  const catalogAgents={};
  const observationTime=Number.isFinite(observedAt)?Math.max(now,observedAt):now;
  const evidence=observationEvidence(verifiedModels,observationTime);
  for (const [agent,{label,models}] of Object.entries(MODEL_CATALOG)) {
    const found=new Map(), familyEntries=[], calls=new Map();
    const verified=new Map(evidence[agent]);
    const defaultLevels={claude:DEFAULT_CLAUDE_EFFORTS,dsh:DEFAULT_DSH_EFFORTS}[agent]??null,metadata=new Map();
    for(const raw of list(entries?.[agent])){
      const {efforts,defaultEffort}=effortMeta(raw),p=metadata.get(raw?.id);
      if(efforts||defaultEffort)metadata.set(raw.id,{efforts:efforts??p?.efforts,defaultEffort:defaultEffort??p?.defaultEffort});
      const call=safeCall(raw?.lastCall,observationTime);
      if(call && (raw.id===call.requestedModel || raw.id===call.observedModel))latestCall(calls,raw.id,call);
    }
    function add(source,id,label,origin=source) {
      const row=candidate(id,label);
      if (!row) return;
      const m=metadata.get(row.id);row.efforts=m?.efforts??defaultLevels;row.defaultEffort=m?.defaultEffort??null;
      familyEntries.push({...row,source:source==='observed'&&!verified.has(row.id)?'catalog':source});
      const previous=found.get(row.id);
      if (!previous) found.set(row.id,{...row,source,group:agent==='host'?'默认':groups[source],sources:[origin],lastCall:calls.get(row.id)??null});
      else if (!previous.sources.includes(origin)) previous.sources.push(origin);
    }
    if (agent!=='host') {
      for (const id of custom[agent]) add('custom',id);
      for (const source of discoverySources) {
        for (const row of list(entries?.[agent])) if (sourceGroups[row?.origin]===source) add(source,row.id,row.label,row.origin);
      }
    }
    for (const id of models) add('builtin',id);
    const flat = [...found.values()];
    catalogAgents[agent]={label,effortSupport:AGENT_EFFORT_SUPPORT[agent]??'none',models:flat.map(e=>e.id),entries:flat};
    if (agent!=='host') catalogAgents[agent].families=buildModelFamilies(agent,familyEntries,{aliasTargets:aliasTargets[agent]});
  }
  return redactData({refreshedAt:Number.isFinite(refreshedAt)?refreshedAt:null, observedAt:Number.isFinite(observedAt)?observedAt:null, cliAt:Number.isFinite(cliAt)?cliAt:null,
    stale:expired(refreshedAt,LIVE_TTL_MS,now)||expired(observedAt,OBSERVED_TTL_MS,now), agents:catalogAgents,customModels:custom,aliasTargets});
}
async function readDisk(file) {
  try { return (await readJson(file)) ?? {}; } catch(e) { if(e instanceof SyntaxError)return {}; throw e; }
}
const cachedEntries = disk => perAgent(a=>{
  const cached=disk.agents?.[a], flat=list(cached?.entries);
  const observed=new Set();
  for (const family of list(cached?.families)) {
    for (const r of [...list(family?.versions),...list(family?.aliases)]) {
      if (r?.source==='observed') observed.add(r.id);
    }
  }
  const cliIds=new Set(a==='codex'?list(disk.cliModels).map(r=>r?.id):[]);
  return flat.flatMap(row=>{
    if(!isSafeModelId(row?.id))return [];
    const legacy=row.source==='live'?(cliIds.has(row.id)?'cli':'cache'):row.source;
    const origins=Array.isArray(row.sources)?row.sources:[legacy,...(observed.has(row.id)?['observed']:[])];
    return [{id:row.id,lastCall:row.lastCall,...effortMeta(row)},...[...new Set(origins)].filter(origin=>Object.hasOwn(sourceGroups,origin)).map(origin=>({
      id:row.id,origin,label:sourceGroups[origin]===row.source?row.label:row.id,
    }))];
  });
});
export async function readCachedModelCatalog(stateHome,{now=Date.now()}={}) {
  const disk=await readDisk(cachePath(stateHome)).catch(()=>({}));
  return buildCatalog({...disk,entries:cachedEntries(disk)},now);
}
// One catalogue per console. Never pass the Antigravity provider's Claude IDs to Claude Code.
export function antigravityCatalog(adapter,{clock=Date.now}={}){
  let pending,ids=[],until=0,live=false;
  async function refresh(){
    try{
      let timer,rows;
      try{rows=await Promise.race([adapter.models(),new Promise(done=>{timer=setTimeout(()=>done(null),5000)})])}
      finally{clearTimeout(timer)}
      const next=[...new Set(list(rows).filter(id=>typeof id==='string'&&isSafeModelId(id)&&/^[a-z0-9][a-z0-9._-]*$/i.test(id)))].slice(0,150);
      live=next.length>0;
      if(live)ids=next;
    }catch{live=false}
    until=clock()+(live?300000:30000);
  }
  return async (agents,force=false,cacheOnly=false)=>{
    if(!adapter?.models||!agents?.gemini)return agents;
    if(!cacheOnly&&(force||clock()>=until||pending)){
      pending??=refresh().finally(()=>{pending=null});
      await pending;
    }
    const base=agents.gemini,known=new Map(base.entries.map(e=>[e.id,e]));
    const verifiedIds=new Set(base.families.flatMap(f=>f.versions.filter(v=>v.trust==='verified').map(v=>v.id)));
    const entries=ids.map(id=>{
      const prev=known.get(id);
      known.delete(id);
      const verified=verifiedIds.has(id);
      const source=verified?'observed':live?'live':'catalog';
      return {...prev,id,label:id,source,group:verified?'近期调用':live?'CLI 目录':'上次目录',
        sources:[...new Set([...(prev?.sources??[]),live?'cli':'catalog'])]};
    });
    // Keep custom/observed references accessible, without presenting old builtins as live CLI options.
    for(const row of known.values())if(!ids.length||row.source!=='builtin')entries.push(row);
    const families=buildModelFamilies('gemini',entries.map(e=>e.source==='observed'&&!verifiedIds.has(e.id)?{...e,source:'catalog'}:e));
    return {...agents,gemini:{...base,entries,models:entries.map(e=>e.id),families,
      cliIds:[...ids],directory:live?'live':ids.length?'cached':'fallback'}};
  };
}
async function localSources(stateHome,home,now) {
  const entries=perAgent(()=>[]);
  const calls=perAgent(()=>new Map()), verified=perAgent(()=>new Map());
  function add(agent,origin,id,label,raw) {
    const row=candidate(id,label,raw);
    if(row) entries[agent].push({...row,origin});
  }
  function recordCall(agent,raw) {
    const call=safeCall(raw,now);
    if (!call) return null;
    const {requestedModel,observedModel,status}=call;
    if(requestedModel)latestCall(calls[agent],requestedModel,call);
    if(observedModel)latestCall(calls[agent],observedModel,call);
    if(observedModel && status==='success' && call.at>(verified[agent].get(observedModel)??-Infinity))verified[agent].set(observedModel,call.at);
    return call;
  }
  const recent=perAgent(()=>new Set());
  const [cache,toml,settings,profiles,catalog]=await Promise.all([
    readJson(join(home,'.codex','models_cache.json')).catch(()=>null),
    readFile(join(home,'.codex','config.toml'),'utf8').catch(()=>''), readJson(join(home,'.claude','settings.json')).catch(()=>null),
    readdir(join(home,'.dsh','profiles'),{withFileTypes:true}).catch(()=>[]), catalogModels(home),
    readRecentModelCalls(home,{now},(agent,row)=>{
      const call=recordCall(agent,row);
      if(call?.observedModel && call.status!=='failure' && recent[agent].size<20)recent[agent].add(call.observedModel);
    }),
  ]);
  for (const a of agents) {
    for (const id of recent[a]) add(a,'observed',callModelId(id));
    for (const id of catalog[a]) add(a,'catalog',id);
  }
  try {
    for await (const [,rows] of new RunLedger(stateHome).records()) for (const event of rows) {
      const agent=event?.agent==='agy'?'gemini':event?.agent;
      if(event?.type!=='stage'||!agents.includes(agent)) continue;
      const status=event.status==='answered'?'success':['failed','cancelled'].includes(event.status)?'failure':'unknown';
      const call=recordCall(agent,{at:typeof event.at==='number'?event.at:Date.parse(event.at),
        requestedModel:event.requestedModel??event.model,observedModel:event.observedModel,status,source:'ledger'});
      if(!call || (event.status!==undefined && status!=='success'))continue;
      add(agent,'observed',call.observedModel);
      if(call.requestedModel!==call.observedModel && isConcreteModelId(agent,call.requestedModel))add(agent,'observed',call.requestedModel);
    }
  } catch { /* Busy or damaged ledger: other local sources remain usable. */ }
  for(const row of list(cache?.models)) if(row?.visibility!=='hide') add('codex','cache',row?.slug,row?.display_name,row);
  for(const match of toml.matchAll(/^\s*(?:model|review_model)\s*=\s*['"]([^'"\r\n]+)['"]/gm)) add('codex','config',match[1]);
  add('claude','config',settings?.model);
  add('claude','config',settings?.env?.ANTHROPIC_MODEL);
  const aliasTargets={claude:{}};
  for (const alias of claudeAliases) {
    const target=settings?.env?.[`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`];
    if (isSafeModelId(target)) {
      aliasTargets.claude[alias]=target.trim();
      add('claude','config',target);
    }
    add('claude','config',alias);
  }
  for(const profile of profiles) if(profile.isDirectory()) add('dsh','config',(await readDshProfileModel(profile.name,home)).model);
  for(const agent of agents)for(const [id,lastCall] of calls[agent])entries[agent].push({id,lastCall});
  return {entries,aliasTargets,calls,verifiedModels:perAgent(agent=>[...verified[agent]])};
}
const inFlight=new WeakMap();
function cliModels(codex,start){
  if(!inFlight.has(codex))inFlight.set(codex,loadModels(codex).then(rows=>({rows,start})).finally(()=>inFlight.delete(codex)));
  return inFlight.get(codex);
}
async function loadModels(codex) {
  let timer;
  try {
    const rows=await Promise.race([Promise.resolve().then(()=>codex.models()),
      new Promise(resolve=>{timer=setTimeout(()=>resolve(null),5000)})]);
    if(!Array.isArray(rows)) return null;
    const valid=rows.filter(r=>!r?.hidden && r?.visibility!=='hide').map(r=>typeof r==='string'?candidate(r):candidate(r?.id??r?.model,r?.displayName??r?.display_name,r)).filter(Boolean);
    return valid.length?valid:null;
  } catch { return null; } finally { clearTimeout(timer); }
}
// Keep the optional adapter result separately: a ten-minute background refresh must
// neither call the CLI nor erase CLI-only models (even when a higher source hid one).
function adapterSnapshot(disk,now) {
  if(!Number.isFinite(disk.cliAt)) return {};
  if(expired(disk.cliAt,LIVE_TTL_MS,now)) return {cliAt:disk.cliAt,cliModels:[]};
  return {cliStartedAt:disk.cliStartedAt??disk.cliAt,cliAt:disk.cliAt,cliModels:list(disk.cliModels).map(r=>candidate(r?.id,r?.label,r)).filter(Boolean)};
}
export async function discoverModelCatalog({stateHome,telemetryHome=homedir(),adapters=null,refresh=false,now:fixedNow,diagnosticAgent,channels=agents}) {
  const now=fixedNow??Date.now();
  const file=cachePath(stateHome);
  const cliAttempted=refresh===true;
  const [local,cli]=await Promise.all([localSources(stateHome,telemetryHome,now),
    cliAttempted && typeof adapters?.codex?.models==='function'
      ? cliModels(adapters.codex,now).then(({rows,start})=>rows===null?null:{cliStartedAt:start,cliAt:fixedNow??Date.now(),cliModels:rows}) : null]);
  // Failure-only IDs belong in diagnostics, never in the selectable catalog or its cache.
  const details=agents.includes(diagnosticAgent)?{recentCalls:[...local.calls[diagnosticAgent]]
    .sort((a,b)=>b[1].at-a[1].at).slice(0,500)}:{};
  return withLock(file+'.lock',async()=>{
    const disk=await readDisk(file);
    const newerDisk=Number.isFinite(disk.refreshedAt)&&disk.refreshedAt>now;
    if(newerDisk&&cli===null){
      return {...buildCatalog({...disk,entries:cachedEntries(disk)},now),...details,...(cliAttempted?{cliRefreshed:false}:{})};
    }
    const baseEntries=newerDisk?cachedEntries(disk):local.entries;
    const aliasTargets=newerDisk?safeAliasTargets(disk.aliasTargets):local.aliasTargets;
    const snapshot=cli!==null && !((disk.cliStartedAt??disk.cliAt)>cli.cliStartedAt) ? cli : adapterSnapshot(disk,now);
    const cached=cachedEntries(disk);
    for(const a of agents)if(!channels.includes(a))baseEntries[a]=cached[a];
    if(!channels.includes('claude'))aliasTargets.claude=safeAliasTargets(disk.aliasTargets).claude;
    baseEntries.codex=baseEntries.codex.filter(row=>row.origin!=='cli');
    for(const row of snapshot.cliModels??[]) baseEntries.codex.push({...row,origin:'cli'});
    const nextRefreshed=Math.max(Number.isFinite(disk.refreshedAt)?disk.refreshedAt:now,now);
    const nextObserved=Math.max(Number.isFinite(disk.observedAt)?disk.observedAt:now,now);
    const verifiedModels=observationEvidence(newerDisk?disk.verifiedModels:local.verifiedModels,nextObserved);
    const prior=observationEvidence(disk.verifiedModels,nextObserved);
    for(const a of agents){
      if(!channels.includes(a)){verifiedModels[a]=prior[a];continue}
      const seen=new Map(verifiedModels[a]);
      for(const [id,at] of prior[a]){
        if(at>(seen.get(id)??0)){
          seen.set(id,at);
          baseEntries[a].push({id,origin:'observed',lastCall:cached[a].find(r=>r.id===id&&r.lastCall)?.lastCall});
        }
      }
      verifiedModels[a]=[...seen];
    }
    const c=buildCatalog({entries:baseEntries,aliasTargets,customModels:disk.customModels,refreshedAt:nextRefreshed,observedAt:nextObserved,cliAt:snapshot.cliAt,verifiedModels},now);
    await atomicJson(file,{...c,...snapshot,verifiedModels});return {...c,...details,...(cliAttempted?{cliRefreshed:cli!==null}:{})};
  });
}
// Merge into the most recent snapshot. A delayed echo must never replace a newer directory.
export async function mergeProbeModels(home,results){
  const file=cachePath(home);
  return withLock(file+'.lock',async()=>{
    const now=Date.now(),disk=await readDisk(file),entries=cachedEntries(disk);
    const verifiedModels=observationEvidence(disk.verifiedModels,now);
    let changed=false;
    for(const a of agents){
      const r=results?.[a],ok=r?.ok?r:r?.baseProbe;
      const id=callModelId(ok?.observedModel),at=ok?.checkedAt;
      if(!ok?.ok||!Number.isFinite(at)||at>now||at<now-callWindow)continue;
      const requested=callModelId(r.requestedModel);
      if(requested&&requested!==id&&isConcreteModelId(a,requested)){
        entries[a].push({id:requested,origin:'observed',lastCall:{observedModel:id,requestedModel:requested,at,status:'success',source:'ledger'}});
        changed=true;
      }
      if(!id||!isConcreteModelId(a,id))continue;
      const verified=new Map(verifiedModels[a]);
      if((verified.get(id)??0)>=at)continue;
      verified.set(id,at);verifiedModels[a]=[...verified];
      entries[a].push({id,origin:'observed',lastCall:{observedModel:id,requestedModel:r.requestedModel,at,status:'success',source:'ledger'}});
      changed=true;
    }
    const catalog=buildCatalog({...disk,entries,verifiedModels},now);
    if(changed)await atomicJson(file,{...catalog,...adapterSnapshot(disk,now),verifiedModels});
    return catalog;
  });
}
export async function saveCustomModel(stateHome,{agent,model,now=Date.now()}) {
  if(!agents.includes(agent)||!isSafeModelId(model)) throw Object.assign(Error('无效代理或模型名'),{status:400});
  const file=cachePath(stateHome);
  return withLock(file+'.lock',async()=>{
    const disk=await readDisk(file),entries=cachedEntries(disk);
    const customModels=perAgent(a=>list(disk.customModels?.[a]));
    customModels[agent]=[...customModels[agent],model.trim()];
    const verifiedModels=observationEvidence(disk.verifiedModels,Number.isFinite(disk.observedAt)?Math.max(now,disk.observedAt):now);
    const c=buildCatalog({...disk,customModels,entries,verifiedModels},now);
    await atomicJson(file,{...c,...adapterSnapshot(disk,now),verifiedModels});return c;
  });
}
