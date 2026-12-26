import {checkReviewIndependence,getModelRank,modelHealthKey} from '../core/failover-policy.mjs';
import {withPools} from './subscriptions.mjs';

const agents=['codex','claude','dsh','gemini'];
export const failoverPolicySchema={type:'object',additionalProperties:false,properties:{
  lockModel:{type:'boolean'},minimumRank:{type:'integer',minimum:1,maximum:3},
  allowedAgents:{type:'array',items:{enum:agents},uniqueItems:true},
  subscriptions:{type:'array',maxItems:16,items:{type:'object',additionalProperties:false,
    required:['agent','model','poolId','requestId','units'],properties:{agent:{enum:agents},model:{type:'string'},
      poolId:{type:'string'},requestId:{type:'string',maxLength:128},
      units:{type:'object',additionalProperties:{type:'number',exclusiveMinimum:0}}}}},
}};
const invalid=()=>{throw Error('无效的故障切换限制')};
export function validateFailoverPolicy(p){
  if(p===undefined)return;
  if(!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).some(k=>!Object.hasOwn(failoverPolicySchema.properties,k)))invalid();
  if(p.lockModel!==undefined&&typeof p.lockModel!=='boolean')invalid();
  if(p.minimumRank!==undefined&&![1,2,3].includes(p.minimumRank))invalid();
  if(p.allowedAgents!==undefined&&(!Array.isArray(p.allowedAgents)||p.allowedAgents.some(a=>!agents.includes(a))))invalid();
  if(p.subscriptions===undefined)return;
  if(!Array.isArray(p.subscriptions)||p.subscriptions.length>16)invalid();
  const seen=new Set(),requests=new Set();
  for(const b of p.subscriptions){
    if(!agents.includes(b?.agent)||!b.model||typeof b.model!=='string'||typeof b.poolId!=='string'||!b.poolId.trim()||
       typeof b.requestId!=='string'||!/^[\p{L}\p{N}_.:@/-]{1,128}$/u.test(b.requestId)||!b.units||typeof b.units!=='object'||Array.isArray(b.units))invalid();
    const key=JSON.stringify([b.agent,b.model]);
    if(seen.has(key)||requests.has(b.requestId))invalid();
    seen.add(key);requests.add(b.requestId);
  }
}

// The caller can narrow the lane's existing fallback list, never add a new target.
export function planAlternatives({home,config,policy={},primary,budget,candidates,reviewBuilder,placementAllowed}){
  const preferred=[],ordinary=[],rejected=[],bookings=new Map();
  const metered=Boolean(budget||config.subscriptionRoutes?.[primary.agent]);
  const allowHost=!metered&&!policy.subscriptions?.length&&!policy.lockModel&&!policy.minimumRank&&!policy.allowedAgents&&!reviewBuilder;
  for(const c of candidates){
    const deny=reason=>rejected.push({agent:c.agent,model:c.model,reason});
    if(policy.lockModel){deny('model_locked');continue;}
    if(!placementAllowed(c)){deny('placement_or_permissions');continue;}
    if(c.agent==='host'&&!allowHost){deny('host_not_allowed');continue;}
    if(policy.allowedAgents&&!policy.allowedAgents.includes(c.agent)){deny('agent_not_allowed');continue;}
    if(policy.minimumRank&&(getModelRank(c.model)??0)<policy.minimumRank){deny('quality_floor');continue;}
    if(reviewBuilder&&checkReviewIndependence({builder:reviewBuilder,reviewer:c})!=='full'){deny('review_collision');continue;}
    const route=config.subscriptionRoutes?.[c.agent];
    const offer=policy.subscriptions?.find(b=>b.agent===c.agent&&b.model===c.model);
    if(!route&&!offer){
      if(metered)deny('no_separate_budget');else ordinary.push(c);
      continue;
    }
    if(!offer||route?.subscriptionOnly!==true||route.poolId!==offer.poolId){deny('unverified_subscription_route');continue;}
    const {poolId,requestId,units}=offer;
    if(requestId===budget?.requestId){deny('duplicate_request');continue;}
    let result;
    try{result=withPools(home,p=>p.check({id:poolId,channel:c.agent,requestId,units}));}
    catch{deny('pool_unavailable');continue;}
    if(!result.ok){deny(result.reason);continue;}
    bookings.set(modelHealthKey(c),{poolId,requestId,units});preferred.push(c);
  }
  return {fallbacks:[...preferred,...ordinary],allowHost,rejected,booking:c=>bookings.get(modelHealthKey(c))};
}
