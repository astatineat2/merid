export const EFFORT_LEVELS=Object.freeze(['none','minimal','low','medium','high','xhigh','max']);
export const EFFORT_SCHEMA=Object.freeze({type:'string',enum:['',...EFFORT_LEVELS]});
export const AGENT_EFFORT_SUPPORT=Object.freeze({codex:'per-model',claude:'cli',dsh:'patch',host:'none',gemini:'none'});
export const DEFAULT_CLAUDE_EFFORTS=Object.freeze(['low','medium','high','xhigh','max']);
export const DEFAULT_DSH_EFFORTS=Object.freeze(['none','low','high','max']);

export const EXTERNAL_AGENTS=Object.freeze(['codex','claude','dsh']);

export function backendAssignment(builder,backend){
  const model=backend.overrideModel?.trim()||builder.model;
  const effort=backend.overrideEffort||(model===builder.model?.trim()?builder.effort:'');
  return {...builder,model,effort};
}

// A concrete model wins as a pair, even if its effort is blank.
export function extractWorkflowModels({lanes,nodes,delivery},isConcrete,{builderFirst=false}={}) {
  const backend=backendAssignment(lanes.builder,nodes.backend);
  const advisors=[lanes.advisor1,lanes.advisor2],builders=[backend,lanes.builder];
  const roles=builderFirst?[...builders,...advisors]:[...advisors,...builders];
  const models={},efforts={};
  for(const {agent,model,effort} of [...roles,delivery.review,lanes.master]) {
    if(!EXTERNAL_AGENTS.includes(agent)||Object.hasOwn(models,agent))continue;
    if(isConcrete(agent,model)) {
      models[agent]=model.trim();
      delete efforts[agent]; // discard any earlier auto-model fallback
    }
    if(effort?.trim()&&!Object.hasOwn(efforts,agent))efforts[agent]=effort.trim();
  }
  return {models,efforts};
}

export function validateEffort(effort,agent){
  if(effort===undefined||effort==='')return '';
  if(!EFFORT_LEVELS.includes(effort))throw Error('无效思考程度');
  if(AGENT_EFFORT_SUPPORT[agent]==='none')throw Error('该代理由型号或宿主档位决定思考深度，不支持独立设置 effort');
  if(agent==='dsh'&&!DEFAULT_DSH_EFFORTS.includes(effort))throw Error('DSH 仅支持 none/low/high/max 思考档位');
  return effort;
}
export function normalizeEffortList(raw){
  if(!Array.isArray(raw))return null;
  return [...new Set(raw.map(e=>typeof e==='string'?e:e?.effort??e?.reasoningEffort).filter(e=>EFFORT_LEVELS.includes(e)))];
}
export function parseClaudeHelpEfforts(helpText){
  const text=String(helpText).split(/^\s*--effort\s+<[^>]+>/m)[1]?.split(/^\s*-/m,1)[0]??'';
  return normalizeEffortList([...text.matchAll(/\(([^)]*)\)/g)].flatMap(m=>m[1].match(/[\w-]+/g)??[]));
}

export const isEffortRejection=(effort,msg)=>Boolean(effort)&&/(?:--effort|reasoning[_ ]?effort|effort|无法应用\s*effort|不支持.*(?:思考|档位)|无效思考程度)/i.test(String(msg??''));
export function mergeEffortProbe(prior,e,now){
  const {baseProbe,effortError,...probe}=e;
  const ec=e.requestedEffort?{effort:e.requestedEffort,model:e.requestedModel??null,ok:Boolean(e.ok),error:e.ok?null:(effortError??e.error),checkedAt:now}:null;
  const nextEc=ec&&!(prior?.effortCheck?.checkedAt>now)?ec:prior?.effortCheck??null;
  if(prior?.checkedAt>now)return nextEc?{...prior,effortCheck:nextEc}:prior;
  let base=probe;
  if(e.requestedEffort&&!e.ok&&(e.effortRejected===true||baseProbe?.ok===true)){
    // Only a successful bare probe provides new evidence about base connectivity.
    base=baseProbe?.ok===true?{...baseProbe,requestedModel:e.requestedModel}:
      prior??{requestedModel:e.requestedModel,ok:null,latencyMs:e.latencyMs,observedModel:null,error:null,checkedAt:null};
  }
  return {...base,...(nextEc?{effortCheck:nextEc}:{})};
}
export function effortReceipt(effort,observedEffort=null,rejected=false){
  const effortStatus=!effort?'default':rejected?'rejected':!observedEffort?'passed':observedEffort===effort?'confirmed':'rejected';
  return {effort:effort||null,observedEffort,effortStatus};
}
export function probeCallLimit({agents=[],efforts={}}={}){
  return [...new Set(agents)].reduce((total,agent)=>total+(efforts?.[agent]?2:1),0);
}
