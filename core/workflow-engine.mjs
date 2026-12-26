import {backendAssignment,validateEffort} from './effort.mjs';
import {checkReviewIndependence} from './failover-policy.mjs';
import {readFileSync} from 'node:fs';
import {resolveEffectiveLanes} from './agent-availability.mjs';
import {compilePrompt} from './prompt-compiler.mjs';
import {redactData} from './redactor.mjs';

export const MODEL_CATALOG = {
  host: {label:'跟随当前宿主（推荐）', models:['auto']},
  gemini: {label:'Antigravity', models:[
    ...['gemini-4-neon','gemini-helium','gemini-4-hydrogen'].flatMap(id=>['low','medium','high','xhigh'].map(level=>id+'-'+level)),
    ...['gemini-4-carbon','claude-opus-5-5','claude-sonnet-5-5'].flatMap(id=>['low','medium','high'].map(level=>id+'-'+level)),
    'gemini-pro-orchestrator-neon','gemini-pro-orchestrator',
  ]},
  claude: {label:'Claude Code CLI', models:['claude-opus-5-5','claude-sonnet-5-5']},
  codex: {label:'Codex (GPT)', models:['gpt-6.2-astra','gpt-6.2-sol','gpt-6.2-mini']},
  dsh: {label:'DSH (DeepSeek)', models:['deepseek-v4.1-flash','deepseek-v4.1-pro']},
};
export const HOST_SUBAGENT_TIERS = Object.freeze([
  Object.freeze({id:'auto',label:'跟随主控默认（auto）'}),
  Object.freeze({id:'inherit',label:'继承主控模型（inherit）'}),
  Object.freeze({id:'pro',label:'高能力档（pro）'}),
  Object.freeze({id:'flash',label:'均衡快速档（flash）'}),
  Object.freeze({id:'flash_lite',label:'极速轻量档（flash_lite）'}),
]);
const HOST_TIER_IDS = new Set(HOST_SUBAGENT_TIERS.map(t => t.id));
const TIER_MAPS = Object.freeze({
  antigravity: Object.freeze({auto:'跟随主控',inherit:'inherit',pro:'pro',flash:'flash',flash_lite:'flash_lite'}),
  claude: Object.freeze({auto:'跟随主控',inherit:'inherit',pro:'opus',flash:'sonnet',flash_lite:'haiku'}),
  codex: Object.freeze({auto:'跟随主控',inherit:'inherit',pro:'高档模型',flash:'均衡模型',flash_lite:'轻量模型'}),
  cursor: Object.freeze({auto:'跟随主控',inherit:'inherit',pro:'高能力档',flash:'均衡档',flash_lite:'轻量档'}),
  generic: Object.freeze({auto:'跟随主控',inherit:'inherit',pro:'高能力档',flash:'均衡档',flash_lite:'轻量档'}),
});
const DISPATCHABLE_HOST_KINDS = new Set(['antigravity','claude']);
export function resolveHostTier(tier='auto', hostKind='antigravity') {
  const kind = Object.hasOwn(TIER_MAPS, hostKind) ? hostKind : 'generic';
  const key = typeof tier === 'string' && tier.trim() ? tier.trim() : 'auto';
  const map = TIER_MAPS[kind];
  if (!Object.hasOwn(map, key)) return {tier:key, effective:key, subagentModel:'inherit', mapped:false};
  const effective = map[key];
  const mapped = kind !== 'antigravity' && ['pro','flash','flash_lite'].includes(key);
  const subagentModel = key === 'auto' || !DISPATCHABLE_HOST_KINDS.has(kind) ? 'inherit' : effective;
  return {tier:key, effective, subagentModel, mapped};
}
export function describeHostClient(clientInfo=null, {env=process.env}={}) {
  const raw = typeof clientInfo?.name === 'string' ? clientInfo.name.replace(/\p{Cc}/gu,'').trim().slice(0,60) : '';
  let kind = 'generic', label = raw || '当前宿主';
  if (/\bantigravity\b|(?:^|[-_\s/])agy(?:$|[-_\s/])/i.test(raw)) { kind = 'antigravity'; label = 'Antigravity'; }
  else if (/claude/i.test(raw)) { kind = 'claude'; label = 'Claude Code'; }
  else if (/codex|openai/i.test(raw)) { kind = 'codex'; label = 'Codex'; }
  else if (/cursor/i.test(raw)) { kind = 'cursor'; label = 'Cursor'; }
  else if (!raw && env?.ANTIGRAVITY_LS_ADDRESS) { kind = 'antigravity'; label = 'Antigravity'; }
  const tiers = HOST_SUBAGENT_TIERS.map(t => {
    const r = resolveHostTier(t.id, kind);
    return {id:t.id, label:r.mapped ? `${t.label} → ${r.effective}` : t.label, effective:r.effective, mapped:r.mapped};
  });
  return redactData({kind, label, rawName:raw||null, tiers});
}
export const DEFAULT_WORKFLOW = JSON.parse(readFileSync(new URL('../config/pipeline.default.json',import.meta.url),'utf8')).workflow;
// Presets only change topology: switching one does not overwrite the user's models or node copy.
function preset(extraAdvisorMode, multiPropose, design) {
  return {extraAdvisorMode, stepsEnabled:{multiPropose,auditPlan:extraAdvisorMode==='audit',gate:true,design,build:true}};
}
export const WORKFLOW_PRESETS = {
  daily:preset('off',false,false), dual:preset('off',true,false),
  triple_parallel:preset('parallel',true,true), supervised_full:preset('audit',true,true),
};
function requireValue(condition, message) { if (!condition) throw new Error(message); }
export function validateModel(model) {
  requireValue(typeof model==='string' && model.trim() && [...model].length<=80 && !/\p{Cc}/u.test(model),'模型名须为 1–80 个非控制字符');
  return model;
}
export function validateAssignment({agent,model,effort=''}) {
  requireValue(typeof agent==='string' && Object.hasOwn(MODEL_CATALOG,agent),'无效岗位代理');
  return {agent,model:validateModel(model),effort:validateEffort(effort,agent)};
}
export function normalizeFallback(entry) {
  requireValue(entry && [Object.prototype,null].includes(Object.getPrototypeOf(entry)) &&
    Reflect.ownKeys(entry).every(k=>['agent','model','effort','costGuard'].includes(k)),'无效备用模型对象');
  const {costGuard='ask'}=entry;
  requireValue(['auto','ask'].includes(costGuard),'无效备用模型费用策略');
  return {...validateAssignment(entry),costGuard};
}
// Merge against a closed schema. Only own, declared fields are ever copied.
function overlay(base, patch, path='workflow') {
  requireValue(patch && typeof patch==='object' && !Array.isArray(patch),`无效对象：${path}`);
  const result=structuredClone(base);
  for(const [key,value] of Object.entries(patch)) {
    const field=`${path}.${key}`;
    requireValue(Object.hasOwn(base,key),`未知字段：${field}`);
    if(key==='fallbacks') {
      requireValue(Array.isArray(value),'备用模型须为数组');
      requireValue(value.length<=3,'每个岗位最多配置 3 个备用模型');
      result[key]=Array.from(value,normalizeFallback);
    } else if(Array.isArray(base[key])) {
      requireValue(Array.isArray(value) && value.length<=40,'无效路径列表：'+field);
      result[key]=[...new Set(value.map(p=>{
        requireValue(typeof p==='string' && p.trim() && !p.includes('..') && !/^(?:[a-z]:|[\\/])/i.test(p.trim()) && !/\p{Cc}/u.test(p),'无效相对路径');
        const relative=p.trim().replaceAll('\\','/').split('/').filter(segment=>segment&&segment!=='.').join('/');
        requireValue(relative,'无效相对路径');return relative;
      }))];
    } else if(typeof base[key]==='object') result[key]=overlay(base[key],value,field);
    else {
      requireValue(typeof value===typeof base[key],`无效类型：${field}`);
      result[key]=value;
    }
  }
  return result;
}
export function normalizeWorkflow(input={}, inherited) {
  const activePreset=input?.activePreset===undefined?(inherited?.activePreset??'daily'):input.activePreset;
  requireValue(typeof activePreset==='string' && Object.hasOwn(WORKFLOW_PRESETS,activePreset),'无效泳道预设');
  const defaults={...DEFAULT_WORKFLOW,...WORKFLOW_PRESETS[activePreset]};
  const base=inherited===undefined?defaults:normalizeWorkflow(inherited);
  const w=overlay(inherited!==undefined&&activePreset!==base.activePreset?{...base,...WORKFLOW_PRESETS[activePreset]}:base,input);
  if(w.lanes.builder.agent!==base.lanes.builder.agent){
    const {builder}=w.lanes;
    const inModel=input.lanes?.builder?.model;
    const inEffort=input.lanes?.builder?.effort;
    const modelCarried=!inModel||inModel===base.lanes.builder.model;
    if(modelCarried){
      builder.model=MODEL_CATALOG[builder.agent]?.models[0]??'auto';
      builder.effort=(inEffort===undefined||inEffort===base.lanes.builder.effort)?'':inEffort;
    }else{
      builder.model=inModel;
      builder.effort=inEffort??'';
    }
    const inOverrideModel=input.nodes?.backend?.overrideModel;
    const inOverrideEffort=input.nodes?.backend?.overrideEffort;
    const overrideModelCarried=inOverrideModel===undefined||(base.nodes.backend.overrideModel!==''&&inOverrideModel===base.nodes.backend.overrideModel);
    if(overrideModelCarried){
      w.nodes.backend.overrideModel='';
      w.nodes.backend.overrideEffort=(inOverrideEffort===undefined||(base.nodes.backend.overrideEffort!==''&&inOverrideEffort===base.nodes.backend.overrideEffort))?'':inOverrideEffort;
    }else{
      w.nodes.backend.overrideModel=inOverrideModel;
      w.nodes.backend.overrideEffort=inOverrideEffort??'';
    }
  }
  requireValue(['off','parallel','audit'].includes(w.extraAdvisorMode),'无效扩展顾问模式');
  const {trigger,directBudgetLines}=w.delivery.review, c=w.collabAdvice;
  const integer=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
  requireValue(integer(w.longRun.hosts.antigravity.minBatches,1,20),'长任务最少批次数须为 1–20 的整数');
  requireValue(['over_budget','always'].includes(trigger)&&integer(directBudgetLines,10,500),'无效审查触发策略或额度');
  // Overlay has already type-checked every supplied field, including legacy enabled.
  const raw=input.collabAdvice;
  if(raw && Object.hasOwn(raw,'enabled') && !Object.hasOwn(raw,'level')) c.level=c.enabled?2:0;
  requireValue(integer(c.level,0,5)&&['advisor1','advisor2'].includes(c.defaultAdvisor)&&integer(c.cooldownMinutes,1,120)&&integer(c.cooldownTurns,1,20),'无效协同顾问配置');
  c.enabled=c.level>0;
  const a=w.auditRounds;
  requireValue(Number.isInteger(a.defaultRounds)&&Number.isInteger(a.maxRounds)&&a.defaultRounds>=1&&a.defaultRounds<=a.maxRounds&&a.maxRounds<=3,'监督轮数须满足 1 ≤ 默认 ≤ 上限 ≤ 3');
  const f=w.failover;
  requireValue(typeof f.enabled==='boolean' && integer(f.cooldownMinutes,1,120) && integer(f.maxSwitchesPerRun,1,10) && ['stop','host'].includes(f.unattended),'无效备用切换策略');
  requireValue(w.lanes.master.agent!=='host' || !w.lanes.master.fallbacks.length,'宿主主控不能配置备用模型');
  for(const lane of [...Object.values(w.lanes),w.delivery.review]) {
    validateAssignment(lane);
    const seen=[lane];
    for(const entry of lane.fallbacks) {
      requireValue(!seen.some(x=>x.agent===entry.agent && x.model===entry.model && x.effort===entry.effort),'备用模型配置重复');
      requireValue(entry.agent!=='host' || entry===lane.fallbacks.at(-1),'宿主只能作为最后一个备用模型');
      requireValue(lane!==w.delivery.review || ['codex','claude','dsh'].includes(entry.agent),'独立审查备用仅支持 codex/claude/dsh');
      seen.push(entry);
    }
  }
  for(const node of [...Object.values(w.nodes),...Object.values(w.delivery)]) {
    requireValue(node.title.trim() && node.title.length<=160 && (node.sub?.length??0)<=1024,'节点标题不能为空或文案过长');
  }
  const {backend}=w.nodes,{builder}=w.lanes;
  if(backend.overrideModel!=='')validateModel(backend.overrideModel);
  const override=backend.overrideModel.trim().toLowerCase();
  const foreign=builder.agent==='host'?!HOST_TIER_IDS.has(override):
    !MODEL_CATALOG[builder.agent].models.includes(override)&&
    (HOST_TIER_IDS.has(override)||Object.values(MODEL_CATALOG).some(entry=>entry.models.includes(override)));
  if(override&&foreign){
    backend.overrideModel='';
    backend.overrideEffort='';
  }
  validateEffort(w.nodes.backend.overrideEffort,w.lanes.builder.agent);
  return w;
}
export function validateWorkflow(input,{warnings}={}) { const w=normalizeWorkflow(input); if(warnings)warnings.push(...workflowWarnings(w)); return w; }
export const detectWorkflowWarnings=input=>workflowWarnings(normalizeWorkflow(input));
// Legacy drafts must still load and preview so the user can repair the roles.
export function reviewConflict(w) {
  const reviewer=w.delivery.review.agent;
  if(w.deliveryEnabled.review && reviewer!=='host' && reviewer===w.lanes.builder.agent)
    return '开发与独立主审同为 '+reviewer+'，更换型号仍会自审。请更换其中一个代理。';
  return '';
}
export function assertReviewRoles(w){
  const reason=reviewConflict(w);
  if(reason)throw Object.assign(Error(reason),{status:400});
}
const reviewOverlaps=w=>{
  const builder=backendAssignment(w.lanes.builder,w.nodes.backend);
  return w.delivery.review.fallbacks.some(reviewer=>checkReviewIndependence({builder,reviewer})!=='full');
};
function workflowWarnings(w,overlap=reviewOverlaps(w)) {
  const {lanes,stepsEnabled:s,extraAdvisorMode:mode}=w;
  const active=[['主控',lanes.master]];
  if(s.multiPropose||s.design)active.push(['协同顾问',lanes.advisor1]);
  if((mode==='parallel'&&s.multiPropose)||(mode==='audit'&&s.auditPlan))active.push([mode==='audit'?'监督顾问':'协同顾问 B',lanes.advisor2]);
  if(s.build)active.push(['代码实现',lanes.builder]);
  const warnings=[];
  for(const [agent,{label}] of Object.entries(MODEL_CATALOG)) {
    const names=active.filter(([,lane])=>lane.agent===agent).map(([name])=>name);
    if(agent!=='host'&&names.length>1)warnings.push(`${names.join('、')}同属 ${label}，思考视角可能趋同（允许配置，仅作温和提醒）。`);
  }
  if(lanes.master.agent!=='host')warnings.push('代理主控会多一次 CLI 转发，可能增加延迟；可继续使用此配置。');
  if(reviewConflict(w))warnings.push(reviewConflict(w));
  const independence=checkReviewIndependence({builder:backendAssignment(lanes.builder,w.nodes.backend),reviewer:w.delivery.review});
  if(independence==='hostSelf')warnings.push('主控自检不能作为独立审查通过，请选择独立的外部审查代理。');
  if(independence==='sameModel')warnings.push('开发与主审使用同一模型，不能作为独立审查通过，请更换审查模型。');
  if(independence==='sameBrand'&&!reviewConflict(w))warnings.push('开发与主审同属同一代理品牌，不能作为独立审查通过，请更换审查代理。');
  if(overlap)warnings.push('审查备用模型与代码实现岗位同模型或同代理品牌，切换后将失去独立审查视角。');
  return warnings;
}
export function validateWorkflowPolicy(trustLevel,maxReviewRounds) {
  requireValue(['L1','L2','L3'].includes(trustLevel),'无效自主权');
  requireValue(Number.isInteger(maxReviewRounds)&&maxReviewRounds>=1&&maxReviewRounds<=5,'代码审查轮数须为 1–5');
}
export async function compileWorkflowPlan(input,{goal='预演当前任务',trustLevel='L2',maxReviewRounds=2,configDir,availability=null,hostInfo=null}={}) {
  validateWorkflowPolicy(trustLevel,maxReviewRounds);
  requireValue(typeof goal==='string'&&goal.trim(),'需要预演目标');
  const w=normalizeWorkflow(input), {stepsEnabled:s,extraAdvisorMode:mode,nodes:n,lanes:l}=w;
  const overlap=reviewOverlaps(w);
  const effective=availability?resolveEffectiveLanes(w,availability):null;
  if(effective){
    // normalizeWorkflow returns a private copy; never rewrite the user's assignments.
    const apply=(lane,e)=>Object.assign(lane,{agent:e.effectiveAgent,model:e.effectiveModel,effort:e.effort});
    for(const [key,e] of Object.entries(effective.lanes))apply(l[key],e);
    apply(w.delivery.review,effective.review);
    if(effective.lanes.builder.degraded)Object.assign(n.backend,{overrideModel:'',overrideEffort:''});
  }
  const hostKind=hostInfo?.kind??'antigravity';
  const hostDispatch=lane=>{
    const r=resolveHostTier(lane?.model,hostKind);
    return {hostTier:r.tier,subagentModel:r.subagentModel,tierMapped:r.mapped};
  };
  const formatHostModel=(lane,isMaster)=>{
    if(!lane||lane.agent!=='host')return lane?.model??null;
    if(isMaster)return `${hostInfo?.label??'当前宿主'} · auto`;
    const r=resolveHostTier(lane.model,hostKind);
    return r.mapped?`${r.tier} → ${r.effective}`:r.tier;
  };
  const phases=[];
  const add=(id,fields)=>phases.push({id,...fields});
  async function promptFor(lane,slot,context) {
    if(lane.agent==='host'){const r=resolveHostTier(lane.model,hostKind);const tierNote=r.tier==='auto'?'':`（子代理档位：${r.mapped?`${r.tier} → ${r.effective}`:r.tier}）`;return `主控兼任${tierNote}：${goal}\n${context}`;}
    const compiled=await compilePrompt({agent:lane.agent,slot,configDir,ir:{goal,context}});
    // Some provider templates omit {{context}}. Keep the lane's remit explicit for every provider.
    return compiled.prompt.includes(context)?compiled.prompt:compiled.prompt+'\n\n'+context;
  }
  add('intake',{master:l.master,goal,nodes:[n.userNeed,n.intake]});
  const peers=s.multiPropose?(mode==='parallel'?['advisor1','advisor2']:['advisor1']):[];
  const advisors=await Promise.all(peers.map(async key=>{
    const lane=l[key],delegated=lane.agent==='host',abstained=Boolean(effective?.lanes[key].degraded);
    return {...lane,...(delegated?hostDispatch(lane):{}),lane:key,node:key==='advisor1'?n.adv1Plan:n.adv2Plan,
      deBiased:!delegated,abstained,prompt:abstained?'代理不可用，本路弃权。':await promptFor(lane,'propose',delegated?'主控兼任，不计独立提案。':'只依据原始需求独立出方案。')};
  }));
  const masterDegraded=Boolean(effective?.lanes?.master?.degraded);
  const advisorDelegated=advisors.filter(advisor=>advisor.agent==='host').length;
  const delegatedToHost=advisorDelegated+(masterDegraded?1:0);
  const independent=(masterDegraded?0:1)+advisors.length-advisorDelegated;
  const proposalSummary={planned:1+peers.length,independent,delegatedToHost,
    abstained:advisors.filter(advisor=>advisor.abstained).length,masterDegraded,quorumMet:independent>=2};
  add('propose',{master:l.master,node:n.masterPlan,mode:['single','parallel_2','parallel_3'][peers.length],advisors});
  if(s.multiPropose)add('synthesize',{master:l.master,node:n.synth1,instruction:'逐条对比，注明采纳来源与未采纳原因。'});
  if(mode==='audit'&&s.auditPlan)add('supervise',{...l.advisor2,...(l.advisor2.agent==='host'?hostDispatch(l.advisor2):{}),nodes:[n.auditNode,n.revisePlan],auditRounds:w.auditRounds,
    instruction:'监督后主控修订；首轮分歧多时先向用户申请加轮，未获准不自动追加。',
    prompt:await promptFor(l.advisor2,'supervise','拍板前审查合成方案：检查盲点、可行性风险和新思路，列出分歧供主控修订。')});
  if(s.gate)add('human_gate',{node:n.gate,pauses:trustLevel!=='L3'});
  if(s.design)add('design_review',{master:l.master,reviewer:{...l.advisor1,...(l.advisor1.agent==='host'?hostDispatch(l.advisor1):{})},nodes:[n.design,n.designRev],instruction:'主控拟稿，顾问审阅，主控取舍改稿。'});
  if(s.build){
    const builder=backendAssignment(l.builder,n.backend);
    add('build_dispatch',{...builder,...(builder.agent==='host'?hostDispatch(builder):{}),nodes:[n.spec,n.backend,n.verify],successVerified:false});
  }
  add('delivery',{steps:Object.entries(w.delivery).filter(([id])=>w.deliveryEnabled[id]).map(([id,step])=>({id,...step,
    ...(id==='review'&&step.agent==='host'?hostDispatch(step):{}),
    ...(id==='review'?{maxReviewRounds}:{}),askFirst:trustLevel==='L1'||Boolean(step.askOnL2&&trustLevel!=='L3')}))});
  // Materialize the baseline route (not speculative extra review rounds). Both the
  // counters and the cards consume these same operations, including non-host masters.
  const op=(node,lane,role,extra={})=>({title:node.title,summary:node.sub??node.title,role,model:lane?.agent==='host'?formatHostModel(lane,role==='主控'):lane?.model??null,
    ...(lane?.agent==='host'&&role!=='主控'?hostDispatch(lane):{}),
    ...(lane?{effort:lane.effort}:{}),callsModel:Boolean(lane&&lane.agent!=='host'),pause:trustLevel==='L1',...extra});
  const master=node=>op(node,l.master,'主控');
  for(const p of phases){switch(p.id){
    case 'intake':p.operations=[master(n.intake)];break;
    case 'propose':p.operations=[master(p.node),...p.advisors.filter(advisor=>!advisor.abstained).map(a=>op(a.node,a,'协同顾问',{blind:a.deBiased}))];break;
    case 'synthesize':p.operations=[master(p.node)];break;
    case 'supervise':p.operations=Array.from({length:p.auditRounds.defaultRounds},()=>[op(n.auditNode,p,'监督顾问'),master(n.revisePlan)]).flat();break;
    case 'human_gate':p.operations=[op(p.node,null,'你',{pause:p.pauses})];break;
    case 'design_review':p.operations=[master(n.design),op(n.designRev,p.reviewer,'协同顾问'),master({title:'取舍并修订设计稿'})];break;
    case 'build_dispatch':p.operations=[master(n.spec),op(n.backend,p,'代码实现'),master(n.verify)];break;
    case 'delivery':p.operations=p.steps.map(step=>op(step,step.agent?step:null,step.agent?'审查代理':'交付',{pause:step.askFirst}));break;
  }}
  return redactData({activePreset:w.activePreset,trustLevel,maxReviewRounds,proposalSummary,warnings:[...workflowWarnings(w,overlap),...(effective?.anyDegraded?['降级岗位本次使用默认 effort，已忽略其思考程度设置和节点覆盖。']:[])],phases,...(effective?{degraded:effective.anyDegraded,singleHostMode:effective.singleHostMode,degradationBanner:effective.banner}:{})});
}
