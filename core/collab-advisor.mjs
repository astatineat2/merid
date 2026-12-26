import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {readJson,atomicJson,withLock} from './task-store.mjs';
import {DEFAULT_WORKFLOW,MODEL_CATALOG} from './workflow-engine.mjs';
import {extractCuratedCandidates,matchLexiconWords,readLexicon,recordLexiconFeedback} from './collab-lexicon.mjs';
import {redactData} from './redactor.mjs';

const hash=s=>createHash('sha256').update(s).digest('hex');
const REJECT_STRONG = /(?<!对)不对(?![吗么？?])|(?<!行)不行(?![吗么？?])|不满意|打回|推倒|重来|\breject(?:ed)?\b|try again/i;
const REJECT_SOFT = /不接受|不符合/;
const SPEC_SUBJECT = /(?<!你.{0,4})(?<!这[个版]?)(?:接口|系统|服务|后端|前端|校验|验证|规则|参数|令牌|字段|协议|策略|token|api)[^。！？\n，,;；]{0,6}(?:不接受|不符合)(?!.{0,4}(?:要求|预期|需求|约定|我))/i;
const REDO = /(?:^|[，,。\s])(?:重做|重写|再改)(?:一?[遍版下])?(?:吧|[!！。]|$)|(?:你|这版|这个?方案|上一?版).{0,6}(?:重做|重写|再改)/;
const TASK = /(?:帮我|请|麻烦|给我|把|需要|准备|来)[^。！？\n]{0,12}(?:重写|重做|重构)|(?:重写|重做)(?:一下)?(?:这个|该|整个)?(?:函数|方法|模块|组件|文件|类|接口|脚本|测试)|(?:函数|方法|模块|组件|文件|类|接口)[^。！？\n]{0,4}(?:重写|重做)/;
export const isRejection = s => typeof s === 'string' && (REJECT_STRONG.test(s) || s.split(/[。！？!?\n，,;；]+/).some(c => REJECT_SOFT.test(c) && !SPEC_SUBJECT.test(c)) || (REDO.test(s) && !TASK.test(s)));
const brands={gemini:'gemini',agy:'gemini',antigravity:'gemini',codex:'openai',gpt:'openai',claude:'anthropic',dsh:'deepseek'};
const brand=s=>brands[String(s).toLowerCase()]??String(s).toLowerCase();
const defaults=DEFAULT_WORKFLOW.collabAdvice;
export const COLLAB_LEVELS=Object.freeze([
  ['从不','不主动建议协同',null],['低','仅关键决策、固定词和开工时建议',2],
  ['中','匹配关键词或长设计讨论时建议',1],['高','较短的设计讨论或明确返工时也建议',0.5],
  ['特高','简短的设计与实现讨论也建议',0.25],['总是','非白名单请求均建议，无轮次或时间冷却',0],
].map(([name,desc,cooldownMultiplier],level)=>Object.freeze({level,name,desc,cooldownMultiplier})));
function resolveLevel(rawCa){
  const raw=Object.hasOwn(rawCa,'level')?rawCa.level:(Object.hasOwn(rawCa,'enabled')?(rawCa.enabled?2:0):defaults.level);
  return Number.isInteger(raw)&&raw>=0&&raw<COLLAB_LEVELS.length?raw:defaults.level;
}
export function effectiveCooldown(policy={}){
  const level=resolveLevel(policy),mult=COLLAB_LEVELS[level].cooldownMultiplier;
  const scale=base=>mult===null?null:mult===0?0:Math.max(1,Math.ceil(base*mult));
  return {level,minutes:scale(policy.cooldownMinutes??defaults.cooldownMinutes),turns:scale(policy.cooldownTurns??defaults.cooldownTurns)};
}
function convKey(id){return hash(String(id))}
const BUILD_START_RE = /开始改|开工|动手改|开始实现|开始编码|启动\s*(?:batch(?=\b|\d)|第[^。！？\n]*?批)|按阵型开始|进入实现|\bstart\s+batch\b|按(?:你(?:的)?|这个|原|既定)?计划\s*(?:开始|进行|推进|执行)|分批推进|(?:batch\s*\d+|第\s*\d+\s*批)\s*(?:开始|启动|推进)|开始\s*(?:batch\s*\d+|第\s*\d+\s*批)/i;
const BUILD_HYPOTHETICAL_RE = /(?:建议|打算|(?<!按.{0,3})计划|后续|以后|到时候|如果|要是|假设|先不要|暂不|不要|别急着)[^。！？\n，,;；]{0,20}(?:开工|开始|动手改|启动|进行|推进|执行)/;
const BUILD_STOP_RE = /(?:先别|别(?:急着)?|暂缓|暂停|先不要|暂不|不要|别再)[^。！？\n，,;；]{0,8}(?:开工|开始|动手|实现|编码|启动|推进|执行)|暂不开工|先讨论/;
const BUILD_CONDITION_RE = /(?:如果|要是|假设|假如)[^。！？\n]{0,24}(?:开工|开始|动手|实现|编码|启动|推进|执行|怎样|如何|会|呢|吗|\?|？)/;
const BUILD_QUESTION_RE = /会怎样|会如何|怎么样|行不行|要不要先|是不是要先/;
const SMALL_TASK_RE = /单文件小修|(?:改|修|修正)(?:一下|一?个|一处)?错别字|查(?:一下)?命令|^(?:你好|谢谢|早上好)[！!。，,\s]*$/;
const BARE_ACK_RE = /^(?:好的|好|行|嗯|ok|收到|明白|了解)[！!。，,\s]*$/i;
const BUILD_NOW_RE = /(?:现在|马上|立刻)(?:开工|开始改|动手改|开始实现|开始编码|启动)/;
export function isBuildStartIntent(text){
  if(typeof text!=='string'||SMALL_TASK_RE.test(text)||/^\s*\/goal\b/i.test(text))return false;
  if(BUILD_STOP_RE.test(text)||BUILD_CONDITION_RE.test(text)||BUILD_QUESTION_RE.test(text))return false;
  return text.split(/[。！？!?\n，,;；]+/).some(clause=>BUILD_START_RE.test(clause)&&(BUILD_NOW_RE.test(clause)||!BUILD_HYPOTHETICAL_RE.test(clause)));
}
const eligible=(availability,agent)=>{
  const entry=availability?.agents?.[agent];
  return !availability||entry?.status==='ok';
};
function routeAdvice(workflow,taskHash,reason,availability=null){
  const builder={...DEFAULT_WORKFLOW.lanes.builder,...workflow.lanes?.builder};
  const review={...DEFAULT_WORKFLOW.delivery.review,...workflow.delivery?.review};
  const bFailed=builder.agent!=='host'&&!eligible(availability,builder.agent);
  const rFailed=review.agent!=='host'&&!eligible(availability,review.agent);
  const builderAgent=bFailed?'host':builder.agent,builderModel=builderAgent==='host'?(bFailed?'auto':builder.model):(workflow.nodes?.backend?.overrideModel||builder.model);
  const reviewerAgent=rFailed?'host':review.agent,reviewerModel=rFailed?'auto':review.model;
  const reviewEnabled=workflow.deliveryEnabled?.review??DEFAULT_WORKFLOW.deliveryEnabled.review;
  const expectedCallsDirectReview=Number(reviewEnabled&&reviewerAgent!=='host');
  const expectedCallsFormation=Number(builderAgent!=='host')+expectedCallsDirectReview;
  return redactData({recommend:'route',reason,builderAgent,builderModel,reviewerAgent,reviewerModel,
    directBudgetLines:review.directBudgetLines,expectedCallsFormation,expectedCallsDirectReview,taskHash,
    markdown:reason+'。本批次按阵型实现预计 '+expectedCallsFormation+' 次外部调用；主控实现并按配置审查预计 '+expectedCallsDirectReview+' 次外部调用。'});
}
const continuous=/全部批次|多批|分批推进|一口气|别停|整个方案|通宵|自主推进|batch\s*\d+\s*[-–~至到]\s*(?:batch\s*)?\d+/i;
export function evaluateLongRunSuggestion({workflow,hostKey,userText='',recentUserTexts=[],activeRoute,batchCount,declined}){
  const cfg=workflow?.longRun?.hosts?.antigravity;
  if(hostKey!=='antigravity'||cfg?.enabled!==true||declined===true||/^\/goal\b/i.test(userText.trimStart()))return null;
  const trimmed=userText.trim();
  const start=isBuildStartIntent(userText);
  if(SMALL_TASK_RE.test(userText)||declinesCollab(userText)||BUILD_STOP_RE.test(userText)||BUILD_CONDITION_RE.test(userText)||BUILD_QUESTION_RE.test(userText)||isRejection(userText)||/仅讨论|只讨论/.test(userText))return null;
  if(trimmed&&!start&&(BARE_ACK_RE.test(trimmed)||BUILD_HYPOTHETICAL_RE.test(userText)))return null;
  const count=batchCount??activeRoute?.batches?.length??0,minimum=cfg.minBatches??3;
  const signal=continuous.test(userText);
  const recent=start&&Array.isArray(recentUserTexts)?recentUserTexts.slice(-8).join('\n'):'';
  const ids=new Set([...recent.matchAll(/batch\s*(\d+)|第\s*(\d+)\s*批/gi)].map(match=>Number(match[1]??match[2])));
  const planned=continuous.test(recent)||ids.size>=minimum||[...recent.matchAll(/(?<!第\s{0,3})(?<!\d)(\d+)\s*(?:个)?批(?:次)?/g)].some(match=>Number(match[1])>=minimum);
  if(!signal&&count<minimum&&!planned)return null;
  return {host:'antigravity',command:'/goal',mergedIntoPreBuild:true,clipboard:Boolean(cfg.clipboard),
    reason:signal?'本轮要求连续推进长任务':count>=minimum?`已规划 ${count} 个批次`:'近期已规划多批次任务'};
}
// Only suppress automatic invitations. Explicit read-only review requests remain valid.
export function declinesCollab(text){
  const compact=String(text??'').replace(/[ \t]/g,'');
  const negative=/(?:不要|不用|不必|无需|禁止|不得|别|请勿|不允许|不需要)(?:再|主动|自动|继续|额外|另外|并行|擅自|自行){0,3}(?:调用|使用|用|邀请|派发|找|让|启动|启用|委派|拉起|请求|询问|建议|提示|进行|发起|把.{0,6}(?:交给|分给|委派给|发给))?(?:其他的?|其它|别的|新的?|任何|额外的?|外部的?|多个|另一个|第二个|独立|子|更多的?){0,3}(?:[多双]?(?:模型|代理|智能体|助手|ai|agents?)|协作|协同|背靠背|claude|codex|dsh|gemini)/i;
  const solo=/(?:只|仅)(?:允许|用|由|让|限)?(?:你|主控|当前助手)(?:自己|独自|独立|单独|一人|一个人|回答|完成|处理)/;
  const english=/\b(?:do not|don't|never|no)\s+(?:(?:call|use|spawn|invoke|consult|ask|delegate to|any|other|additional|external|another|more|new)\s+){0,5}(?:sub[- ]?)?(?:agents?|models?|assistants?|delegation|collaboration)\b/i;
  const readOnly=/(?:本次|这次|仅限|只做|全程|请|^|[，。；])只读|只看不改|仅查看|只查看|只分析不修改|read[- ]only (?:mode|analysis)/i;
  const wantsReview=/(?:请|邀请|让|找|调用|使用|需要)(?:其他|另一个|多个|外部)?(?:模型|智能体|代理|Claude|Codex|DSH|Gemini)|背靠背|多模型协作/i;
  return negative.test(compact)||solo.test(compact)||english.test(text)||
    ((readOnly.test(compact)||readOnly.test(text))&&!wantsReview.test(compact));
}
export function evaluateCollabAdvice({stage='pre_plan',userText='',recentUserTexts=[],workflow={},hostBrand='gemini',health=null,availability=null,activeRoute=null,cooldownState=null,lexicon=null,longRunSuggestion=null,conversationId='default',now=Date.now()}={}){
  const rawCa=workflow.collabAdvice??{},eff=effectiveCooldown(rawCa),{level}=eff;
  const policy={...defaults,...rawCa},lanes={...DEFAULT_WORKFLOW.lanes,...workflow.lanes};
  const text=userText.trim(),taskHash=hash(text.replace(/\s+/g,' ').toLowerCase()).slice(0,24),none={recommend:'none',taskHash};
  if(level===0||!text||declinesCollab(text)||/^(?:查(?:一下)?命令|改(?:一下)?文案|单文件小修|你好|谢谢)/.test(text))return none;
  const matches=stage==='pre_build'||level===5?null:matchLexiconWords(text,lexicon);
  const rawMatched=matches?(level===1?matches.pinnedMatches:matches.allMatches):[];
  let recommend,reason;
  if(stage==='pre_build'){
    if(activeRoute||!(workflow.stepsEnabled?.build??DEFAULT_WORKFLOW.stepsEnabled.build)||(!longRunSuggestion&&!isBuildStartIntent(text)))return none;
    recommend='route';reason='即将进入编码实现，请先确认执行路由';
  }else if(level>=3&&level<5&&['pre_plan','post_plan'].includes(stage)&&text.length>=40&&isRejection(text)){
    recommend='review';reason='本轮明确要求返工';
  }else if(stage==='pre_plan'&&(level===5||rawMatched.length||
      level>=2&&text.length>=(level>=3?80:160)&&/设计|方案|design/i.test(text)||
      level>=4&&text.length>=40&&/设计|方案|接口|实现|design|api/i.test(text))){
    recommend='co_propose';reason=level===5?'按当前协同偏好邀请顾问':'涉及需要比较取舍的设计';
  }else if(stage==='post_plan'&&(level===5||/拍板|定案|定稿|方案.{0,10}(?:确认|选择|评审)|待决|二选一|which proposal/i.test(text)||recentUserTexts.length>=2&&recentUserTexts.slice(-2).every(isRejection))){
    recommend='review';reason=level===5?'按当前协同偏好审查方案':'方案待定或已连续返工';
  }
  else return none;
  const matchedWords=stage==='pre_plan'&&recommend==='co_propose'?rawMatched:[];
  const metadata={level,matchedWords};
  const conv=cooldownState?.conversations?.[convKey(conversationId)],task=conv?.tasks?.[taskHash];
  if(task?.dismissed||conv?.muted&&recommend!=='route'||task?.shown?.includes(recommend)||level<5&&conv?.lastAt!=null&&(now-conv.lastAt<eff.minutes*60000||conv.turn-conv.lastTurn<eff.turns))return none;
  if(recommend==='route')return {...routeAdvice(workflow,taskHash,reason,availability),...metadata};
  const first=policy.defaultAdvisor,other=first==='advisor1'?'advisor2':'advisor1';const avoidedSameBrand=brand(lanes[first].agent)===brand(hostBrand);
  const key=[first,other].find(k=>{const agent=lanes[k].agent,h=health?.[agent];return agent!=='host'&&eligible(availability,agent)&&brand(agent)!==brand(hostBrand)&&h!==false&&h?.available!==false&&h?.headlessAvailable!==false&&h?.appServerAvailable!==false});
  if(!key)return {...none,unavailableReason:'没有可用的异品牌顾问'};
  const {agent,model}=lanes[key],agentLabel=MODEL_CATALOG[agent]?.label??agent,expectedCalls=1;
  const lead='💡 **经纬协同** · '+reason+'，建议请 **'+agentLabel+' · '+model+'**'+(avoidedSameBrand?'（已避开同品牌宿主）':'');
  const action=recommend==='review'?' 独立挑刺审查':' 背靠背另写一版对比';
  const codes=recommend==='review'?'回复 `w1` 审查 · `w2` 背靠背对比':'回复 `w2` 对比 · `w1` 改为只审';
  return redactData({...metadata,recommend,reason,agent,agentLabel,model,advisor:key,avoidedSameBrand,expectedCalls,taskHash,markdown:lead+action+'（预计调用 '+expectedCalls+' 次）\n'+codes+' · `w0` 本会话不再提示'});
}
const file=home=>join(home,'collab-cooldown.json');
export const readCooldownState=home=>readJson(file(home),{conversations:{}});
export const isAdviceMuted=async(home,id)=>Boolean((await readCooldownState(home)).conversations?.[convKey(id)]?.muted);
async function change(home,id,fn){const p=file(home);return withLock(p+'.lock',async()=>{
  const state=await readCooldownState(home),key=convKey(id),conv=state.conversations[key]??={turn:0,tasks:{}};
  const result=await fn(state,conv);
  // Bound the synchronous hook's working set without evicting the current conversation.
  delete state.conversations[key];
  if(conv.turn||Object.keys(conv.tasks).length||conv.latest||conv.muted)state.conversations[key]=conv;
  for(const stale of Object.keys(state.conversations).slice(0,-64))delete state.conversations[stale];
  for(const stale of Object.keys(conv.tasks).slice(0,-64))delete conv.tasks[stale];
  await atomicJson(p,state);return result;
});}
function taskFor(conv,key){if(typeof key!=='string'||!/^[-\da-z]{1,128}$/i.test(key)||Object.hasOwn(Object.prototype,key))throw Error('无效任务指纹');return conv.tasks[key]??={shown:[]}}
function saveShown(state,conv,id,advice,now,candidateWords){const task=taskFor(conv,advice.taskHash);if(task.dismissed||task.shown.includes(advice.recommend))return false;
  if(advice.recommend!=='route'){
    if(advice.matchedWords?.length||!task.matchedWords?.length)task.matchedWords=advice.matchedWords??[];
    if(Array.isArray(candidateWords)&&(candidateWords.length||!task.candidateWords?.length))task.candidateWords=candidateWords;
  }
  task.shown.push(advice.recommend);conv.lastAt=now;conv.lastTurn=conv.turn;conv.latest=redactData({...advice,conversationId:id,at:now});state.latest=conv.latest;return true;}
// Evaluation and publication share a mutex; concurrent hook/MCP requests cannot both emit a suggestion.
export const declineLongRun=(home,conversationId)=>change(home,conversationId,state=>{(state.longRunDeclined??={})[convKey(conversationId)]=true});
export async function evaluateAndRecord(home,args){
  const {conversationId='default',now=Date.now()}=args;
  const lexicon=args.lexicon===undefined?await readLexicon(home):args.lexicon;
  return change(home,conversationId,(state,c)=>{
    c.turn++;
    const rejected=isRejection(args.userText);
    const recent=args.recentUserTexts?.length?args.recentUserTexts:[c.previousNegative?'打回':'',rejected?'打回':''];
    const longRunSuggestion=evaluateLongRunSuggestion({...args,declined:state.longRunDeclined?.[convKey(conversationId)]});
    const stage=args.stage??(longRunSuggestion&&!args.activeRoute?'pre_build':recent.length>=2&&recent.slice(-2).every(isRejection)?'post_plan':'pre_plan');
    c.previousNegative=rejected;
    const advice=evaluateCollabAdvice({...args,lexicon,now,stage,longRunSuggestion,recentUserTexts:recent,cooldownState:state});
    if(advice.recommend==='route'&&longRunSuggestion)advice.longRunSuggestion=longRunSuggestion;
    if(advice.recommend!=='none'){
      const candidates=advice.recommend==='route'?undefined:extractCuratedCandidates(args.userText??'');
      saveShown(state,c,conversationId,advice,now,candidates);
    }
    return advice;
  });
}
export async function readLatestAdvice(home,conversationId){const s=await readCooldownState(home);return redactData((conversationId?s.conversations[convKey(conversationId)]?.latest:s.latest)??null)}
const feedbackChains=new Map();
function enqueueFeedback(home,fb){
  const prev=feedbackChains.get(home)??Promise.resolve();
  const next=prev.then(()=>recordLexiconFeedback(home,fb)).catch(()=>{});
  feedbackChains.set(home,next);
  next.finally(()=>{if(feedbackChains.get(home)===next)feedbackChains.delete(home);});
  return next;
}
async function decide(home,{conversationId,taskHash,now=Date.now()},decision){
  // Only a caller that could not name its conversation may fall back to a unique taskHash match.
  const named=conversationId!==undefined;conversationId??='default';
  let fb;
  const result=await change(home,conversationId,(s,own)=>{
    let c=own;
    const key=taskHash??c.latest?.taskHash;
    // Hosts that cannot see their own conversation id still reply with the shown taskHash.
    if(!named&&taskHash&&!Object.hasOwn(c.tasks,taskHash)){
      const hits=Object.values(s.conversations).filter(o=>o!==own&&o?.tasks&&Object.hasOwn(o.tasks,taskHash));
      if(hits.length===1)c=hits[0];
    }
    if(!key||!Object.hasOwn(c.tasks,key))return {changed:false};
    const t=taskFor(c,key),owner=c.latest?.conversationId??conversationId;
    let changed;
    if(decision==='restore'){
      changed=!!t.dismissed||!!c.muted;t.dismissed=false;t.accepted=false;t.shown=[];c.muted=false;
      if(c.latest?.taskHash===key)c.lastAt=null;
    }else if(!t.shown?.length){
      return {changed:false,taskHash:key,dismissed:!!t.dismissed};
    }else if(decision==='w0'){
      // w0: silence advisor prompts for the rest of this conversation, not just this sentence.
      changed=!t.dismissed||!c.muted;t.dismissed=true;c.muted=true;
    }else{
      changed=!t.accepted;t.accepted=true;
    }
    if(c.latest?.taskHash===key){
      Object.assign(c.latest,{dismissed:!!t.dismissed,accepted:!!t.accepted});
      if(s.latest?.conversationId===owner)s.latest=c.latest;
    }
    if(changed&&(decision==='w0'||decision==='accept')&&!(t.shown?.length&&t.shown.every(r=>r==='route'))){
      fb={decision,matchedWords:t.matchedWords??[],candidateWords:t.candidateWords??[],conversationId:owner,now};
    }
    return {changed,taskHash:key,dismissed:!!t.dismissed,muted:!!c.muted};
  });
  // Only enqueue lexicon feedback after the cooldown state has durably committed.
  if(fb)await enqueueFeedback(home,fb);
  return result;
}
export const dismissTaskAdvice=(home,args)=>decide(home,args,'w0');
export const restoreTaskAdvice=(home,args)=>decide(home,args,'restore');
export const acceptTaskAdvice=(home,args)=>decide(home,args,'accept');
