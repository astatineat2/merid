import {join} from 'node:path';
import {workflowLocation} from '../core/workflow-run.mjs';
import {readJson} from '../core/task-store.mjs';
import {checkReviewIndependence,modelHealthKey,readModelHealth,getModelRank,EFFORT_RANK} from '../core/failover-policy.mjs';
import {isConcreteModelId,isSafeModelId} from '../core/model-discovery.mjs';
import {projectStateHome,projectKey} from '../core/project-settings.mjs';
import {CONNECTIVITY_TTL_MS,readConnectivity} from '../core/agent-availability.mjs';
import {projectPerformance} from './model-performance.mjs';
import {rankModels} from '../core/model-recommendation.mjs';
import {validateFailoverPolicy} from './failover-dispatch.mjs';

export const recommendationSchema={type:'object',additionalProperties:false,required:['enabled'],properties:{
  enabled:{type:'boolean'},autoApply:{type:'boolean'},locked:{type:'boolean'},
  difficulty:{enum:['easy','medium','hard']},preference:{enum:['quality','cost','speed','balanced']}
}};
function validate(input){
  if(input===undefined)return;
  const schema=recommendationSchema.properties;
  if(!input||typeof input!=='object'||Array.isArray(input)||typeof input.enabled!=='boolean'||
    Object.entries(input).some(([k,v])=>!Object.hasOwn(schema,k)||
      (schema[k].enum?!schema[k].enum.includes(v):typeof v!=='boolean'))||
    (!input.enabled&&input.autoApply)||(input.enabled&&!input.difficulty))
    throw Error('Invalid recommendation settings');
  return input.enabled?input:undefined;
}

function policyBlock(c,policy){
  if(policy?.allowedAgents&&!policy.allowedAgents.includes(c.agent))return 'policy';
  if(policy?.minimumRank&&(getModelRank(c.model)??0)<policy.minimumRank)return 'policy';
  return null;
}

async function readiness(home,key,c){
  try{return await checkEvidence(home,key,c)}catch{return 'unavailable'}
}
async function checkEvidence(home,key,c){
  const now=Date.now();
  const health=await readModelHealth(projectStateHome(home,key),{now});
  if(health[modelHealthKey(c)]?.state==='open')return 'unavailable';
  const agent=(await readConnectivity(home,{now})).agents[c.agent];
  if(!agent||agent.stale||agent.ok!==true||agent.uncertain)return 'unavailable';
  const probes=await readJson(join(home,'model-probes-'+c.agent+'.json'),[]);
  if(!Array.isArray(probes))return 'unavailable';
  const proof=[...probes,agent].filter(x=>x?.requestedModel===c.model&&Number.isSafeInteger(x.checkedAt))
    .sort((a,b)=>b.checkedAt-a.checkedAt)[0];
  if(!proof||proof.checkedAt>now||now-proof.checkedAt>CONNECTIVITY_TTL_MS)return 'probe_required';
  if(proof.ok!==true||proof.observedModel!==c.model)return 'unavailable';
  return null;
}

function autoBlock({cfg,args,settings,primary,choice}){
  if(settings.trustLevel==='L1'||choice.costGuard!=='auto')return 'approval';
  if(primary.agent!==choice.agent)return 'channel_change';
  if(!settings.workflow.failover.enabled)return 'approval';
  if(cfg.subscriptionRoutes?.[choice.agent]||args.failoverPolicy?.subscriptions?.length||args.budget?.poolId)return 'subscription';
  if(args.budget)return 'budget';
  const before=getModelRank(primary.model),after=getModelRank(choice.model);
  if(before===null||after===null||after>before||EFFORT_RANK[choice.effort]>EFFORT_RANK[primary.effort])return 'upgrade';
  return null;
}

// Operates only on resolveWorkflow's private normalized copy. No live model tests,
// budget reservations or configuration writes occur when generating a preview.
export async function recommend({home,key,cfg,args,settings}){
  const option=validate(args.recommendation);
  if(!option)return;
  if(!key)throw Error('Project required for recommendations');
  validateFailoverPolicy(args.failoverPolicy);
  const {workflow:w}=settings,primary=w.lanes.builder,node=w.nodes.backend;
  const {difficulty,preference='balanced',autoApply=false}=option;
  const report={difficulty,preference,autoApply,applied:false,winner:null,rows:[],minSamples:5};
  const stop=reason=>({...report,reason});
  if(!w.stepsEnabled.build||primary.agent==='host')return stop('not_applicable');
  if(option.locked||node.overrideModel||node.overrideEffort||args.desktopReuse||args.failoverPolicy?.lockModel||
     args.model!==undefined||args.effort!==undefined)return stop('locked');
  const choices=[primary,...primary.fallbacks].filter(c=>c.agent!=='host'&&isSafeModelId(c.model));
  if(choices[0]!==primary||!isConcreteModelId(primary.agent,primary.model))return stop('unknown_model');
  const {groups}=await projectPerformance(home,args.repoPath);
  const candidates=choices.map(({agent,model,effort})=>({model,effort:effort??'',
    channel:workflowLocation('backend',agent,args.visibility)==='desktop'?'codex_desktop':agent}));
  const ranked=rankModels({groups,candidates,taskType:'backend',difficulty,preference});
  report.rows=ranked.rows.map((row,i)=>({...row,...candidates[i],agent:choices[i].agent}));
  if(report.rows.filter(r=>r.reason==='eligible').length<2||report.rows[0].reason!=='eligible')
    return stop('insufficient');
  if(ranked.winner===null)return stop('tie');
  const i=ranked.winner,c=choices[i],review=w.delivery.review;
  if(!isConcreteModelId(c.agent,c.model))return stop('unknown_model');
  if(policyBlock(c,args.failoverPolicy))return stop('policy');
  if(w.deliveryEnabled.review&&[review,...review.fallbacks].some(r=>checkReviewIndependence({builder:c,reviewer:r})!=='full'))
    return stop('review_collision');
  if(i&&workflowLocation('backend',c.agent,args.visibility)!==workflowLocation('backend',primary.agent,args.visibility))
    return stop('channel_change');
  report.winner=i;
  if(!i)return stop('current');
  const readinessBlock=await readiness(home,key,c);
  if(readinessBlock){report.winner=null;return stop(readinessBlock)}
  if(!autoApply)return stop('suggested');
  const block=autoBlock({cfg,args,settings,primary,choice:c})||readinessBlock;
  if(block)return stop(block);
  if(c.model===primary.model&&!c.effort&&primary.effort)return stop('approval');
  node.overrideModel=c.model;
  node.overrideEffort=c.effort;
  report.applied=true;
  return stop('applied');
}

// Do not let a later dispatch fall back to the saved pipeline, silently replace
// a caller's explicit model, or use an expired probe to send a paid request.
export async function bindRecommendation(home,cfg,context,args,agent){
  const r=context?.run?.execution?.recommendation;
  if(!r?.applied||context.nodeId!=='backend')return args;
  const c=r.rows[r.winner],policy=args.failoverPolicy;
  validateFailoverPolicy(policy);
  if(agent!==c.agent||args.threadId||args.sessionId||args.budget?.poolId||cfg.subscriptionRoutes?.[agent]||
     policy?.subscriptions?.length||policy?.lockModel&&args.model!==c.model||policyBlock(c,policy)||
     args.model!==undefined&&args.model!==c.model||args.effort!==undefined&&args.effort!==c.effort||
     await readiness(home,await projectKey(context.run.repoPath),c))
    throw Error('推荐条件已变化。请核对型号锁定和预算，若探测过期可手动复测原型号后重试。');
  return {...args,model:c.model,effort:c.effort,failoverPolicy:{...policy,lockModel:true}};
}

export {validate as validateRecommendation};
