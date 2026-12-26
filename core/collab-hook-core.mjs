import {join} from 'node:path';
import {readConnectivityStatus} from './agent-availability.mjs';
import {localConfig,resolveConfigDir,stateHome} from '../adapters/adapter-contract.mjs';
import {getActiveWorkflowRun} from './workflow-run.mjs';
import {readJson} from './task-store.mjs';
import {normalizeWorkflow} from './workflow-engine.mjs';
import {RunLedger} from './run-ledger.mjs';
import {readExecutionRoute,resolveRepoIdentity} from './execution-route.mjs';
import {quickIntent,intentMessage} from './quick-intent.mjs';
import {isAdviceMuted,declinesCollab,evaluateAndRecord,isBuildStartIntent,dismissTaskAdvice,acceptTaskAdvice} from './collab-advisor.mjs';

// Hosts such as Claude Code cannot see their own session id; spell it out so the reply lands on the right task.
const idArg=conversationId=>/^[\w.:-]{1,128}$/.test(conversationId??'')?`conversationId="${conversationId}"`:'当前 conversationId';

function routeMessage(advice, workflow, {id,askTool,mcpTool}, conversationId) {
  const ask = askTool ? `立即调用 ${askTool} 弹出执行路由单选题` : '在回复开头原样输出参考文案并列出执行路由供用户选择';
  const goal=advice.longRunSuggestion;
  return [advice.markdown,
    `${ask}，不要先改代码。请根据本批次范围把推荐项放在首位，标注 (Recommended) 并给一句理由；每项都标明预计外部调用次数。`,
    ...(goal?[`同题首选项 1：/goal 按阵型连续推进（${goal.reason}，本批预计 ${advice.expectedCallsFormation} 次外部调用）。点选时用 routeMode="formation", longRun="goal"；其余路线用 longRun="skip"。传 hostKey="antigravity" 和已批准的 batches，展示 goalCommand 供用户发送，不另弹窗。`]:[]),
    ...(id==='claude' ? [`若当前宿主无 ${askTool} 工具，则在回复开头原样输出参考文案并列出路由。`] : []),
    `formation：按阵型实现（${advice.builderAgent} / ${advice.builderModel}），预计 ${advice.expectedCallsFormation} 次外部调用。`,
    `direct_review：主控实现，按配置审查（${advice.reviewerAgent} / ${advice.reviewerModel}），预计 ${advice.expectedCallsDirectReview} 次外部调用。`,
    workflow.delivery.review.trigger==='always'?'当前配置始终要求审查，不得列出 direct 选项。':
      `仅当本批次预计有效改动不超过 ${advice.directBudgetLines} 行且不碰受保护路径时，才列 direct：主控直改，0 次调用不审；无法确定时不列。`,
    `等待用户${id==='antigravity'?'点选':'选择'}，再先调用 ${mcpTool}(action="route_decide", routeMode=所选路由)；传入本仓库 repoPath 与 ${idArg(conversationId)}，确认落盘后再开始改代码。`,
  ].join('\n');
}

function adviceMessage(advice, {id,askTool,mcpTool}, conversationId) {
  const target=`${advice.agentLabel}（${advice.model}）${advice.avoidedSameBrand?' · 已避开同品牌宿主':''}`;
  const calls=advice.expectedCalls??1;
  const optList=advice.recommend==='review'
    ?[`"(Recommended) 请 ${target} 独立挑刺审查（w1，预计调用 ${calls} 次）"`,`"请 ${target} 背靠背另写一版对比（w2，预计调用 ${calls} 次）"`,`"仅主控直接回答，本会话不再提示（w0）"`]
    :[`"(Recommended) 邀请 ${target} 背靠背另写一版对比（w2，预计调用 ${calls} 次）"`,`"先由主控直接出方案，出完后再决定是否请 ${target} 审查（w1）"`,`"仅主控直接回答，本会话不再提示（w0）"`];
  return [
    askTool?'【经纬协同弹窗指令 · 立即执行】':'【经纬协同建议】',
    ...(askTool ? [
      `检测到本轮讨论${advice.reason}。在读取工作区文件或撰写长方案之前，请立刻将调用 ${askTool} 工具作为第一步（无需先列目录、无需读取 hooks/插件源码；若当前宿主无 ${askTool} 工具，则在回复开头原样输出参考文案）。`,
      `请用 ${askTool} 弹出 1 道单选问题：`,
      `- question: "经纬协同建议：${advice.reason}，本次是否邀请 ${target} 参与？（预计调用 ${calls} 次）"`,
      `- options: [${optList.join(', ')}]`,
    ] : ['请在回复开头原样输出参考文案，等待用户回复 w0、w1 或 w2。']),
    `用户${id==='antigravity'?'点选':'选择'}后先调用 ${mcpTool}(action="collab_advice", decision=所选 ${id==='antigravity'?'w0/w1/w2':'w0、w1 或 w2'}, taskHash="${advice.taskHash}", ${idArg(conversationId)}) 记录选择；w0 表示本会话不再提示协同建议。选 w2 严格用只读背靠背模式派发；选 w1 只读审查；选 w0 直接由主控正常回答。`,
    '参考文案：\n'+(id==='claude'?advice.markdown.replace(/`(w[012])`/g,'$1'):advice.markdown),
  ].join('\n');
}

export async function computeHookAdvice({conversationId,userText,stage,recentUserTexts,batchCount,cwd,hostProfile,configDir,env}) {
  const environment=env??process.env;
  if (environment.WARP_WORKER==='1') return {silent:true};
  if (typeof conversationId!=='string'||!conversationId||conversationId.length>256||typeof userText!=='string'||!userText.trim()) return {silent:true};
  const dir=resolveConfigDir({configDir,env:environment});
  const home=stateHome(await localConfig(join(dir,'config.json'))), ledger=new RunLedger(home);
  const text=userText.trim();
  const reply=/^(?:(?:经纬(?:协同)?|warp|回复)\s*[:：/]?\s*|\/)?(w[012])(?:$|[\s:：,，(（])/i.exec(text)?.[1]?.toLowerCase();
  if (reply) {
    const mute=reply==='w0', r=await (mute?dismissTaskAdvice:acceptTaskAdvice)(home,{conversationId});
    if (r.changed) await ledger.append('collab',{type:'collab_advice',decision:mute?'dismissed':'accepted',taskHash:r.taskHash});
    return {silent:true};
  }
  const key=cwd?await resolveRepoIdentity(cwd,{strictGit:true}).catch(()=>null):null;
  const activeRun=(key?await getActiveWorkflowRun(home,{conversationId,projectKey:key}):null)
    ??await getActiveWorkflowRun(home,{conversationId,projectKey:null});
  const {askTool,mcpTool}=hostProfile;
  const reminder=activeRun?`【进度打点提醒】当前活跃 Run ${activeRun.runId.slice(0,8)}（节点：${activeRun.activeNodeId || '待推进'}，状态：${activeRun.status}），推进阶段${askTool?`或调用 ${askTool}`:''} 时请顺手调用 ${mcpTool}(action="workflow_run", runAction="step"${activeRun.repoPath?', repoPath='+JSON.stringify(activeRun.repoPath):''}) 同步进度。`:null;
  const pipeline=await readJson(join(dir,'pipeline.json'),{}),workflow=normalizeWorkflow(pipeline.workflow);
  const activeRoute=await readExecutionRoute(home,{repoPath:cwd,conversationId});
  const longRun=hostProfile.capabilities?.longRun;
  if(activeRoute&&longRun?.prefixRe.test(text))return {silent:true};
  const plan=quickIntent(text);
  if(plan&&!declinesCollab(text)&&!activeRoute&&!activeRun&&workflow.collabAdvice?.level!==0&&!await isAdviceMuted(home,conversationId))
    return {silent:false,kind:'advice',text:intentMessage(plan,mcpTool)};
  const inferredStage=stage??(/拍板|定案|定稿/.test(text)?'post_plan':isBuildStartIntent(text)?'pre_build':undefined);
  const {agentAvailability}=await readConnectivityStatus(home);
  const advice=await evaluateAndRecord(home,{availability:agentAvailability,userText:text,recentUserTexts:recentUserTexts??[],stage:inferredStage,batchCount,workflow,conversationId,activeRoute,hostKey:longRun?hostProfile.id:undefined,hostBrand:hostProfile.brand});
  if (advice.recommend==='none') return reminder?{silent:false,text:reminder,kind:'reminder'}:{silent:true};
  await ledger.append('collab',{type:'collab_advice',decision:'suggested',taskHash:advice.taskHash});
  const route=advice.recommend==='route';
  const message=route?routeMessage(advice,workflow,hostProfile,conversationId):adviceMessage(advice,hostProfile,conversationId);
  return {silent:false,text:[message,reminder].filter(Boolean).join('\n'),kind:route?'route':'advice'};
}
