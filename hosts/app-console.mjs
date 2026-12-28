import {recommendationSchema} from './model-recommendation.mjs';
import {budgetSchema} from './budget-control.mjs';
import {WORKFLOW_VISIBILITIES,WORKFLOW_CONFIRMATIONS} from '../core/workflow-run.mjs';
import {listActivities} from '../core/activity-board.mjs';
import {projectKey,projectOverrideSchema,optionalRepoPath} from '../core/project-settings.mjs';
import {EFFORT_SCHEMA} from '../core/effort.mjs';
import {EXTERNAL_AGENTS,PROBE_AGENTS} from '../core/agent-availability.mjs';
import {consoleOperations} from './console-operations.mjs';
import {diff_stat} from '../core/worktree.mjs';
import {redact,redactData} from '../core/redactor.mjs';
import {recordRecentWorktree} from '../core/workspace-conversations.mjs';

export const resource = {uri:'ui://codex-dual-bridge/console.html',name:'经纬 · Merid',
  mimeType:'text/html;profile=mcp-app',_meta:{ui:{prefersBorder:false,permissions:{clipboardWrite:{}}}}};
export const consoleTabs=['pipeline','prompts','monitor','usage'];
const actions=['desktop_control','workflow_notices','workflow_notice_update','project_list','failover_status','failover_restore_primary','failover_decide','workflow_run','workflow_run_poll','workflow_run_list','workflow_run_get','model_performance','model_catalog','model_diagnostics','model_provider_import','model_probe','save_custom_model','connectivity_probe','collab_advice_latest','collab_dismiss','collab_restore','collab_lexicon_get','collab_lexicon_update','collab_lexicon_reset','git_hook_status','install_git_hook','route_check','update_workflow','workflow_dry_run','update_pipeline','dry_run','prompt_preview','prompt_save','prompt_reset','handoff_publish','handoff_claim','handoff_complete','handoff_ai_draft','recent_worktrees','recent_conversations','cancel_job','read_diff','history_query','usage_query','budget_snapshot','budget_configure','budget_reconcile','subscription_list','subscription_save','subscription_update','subscription_refresh','subscription_finish'];
const string={type:'string'},worktreePath=string;
const schema=(properties,required=[])=>({type:'object',additionalProperties:false,properties,...(required.length?{required}:{})});
export const probeModelsSchema=schema(Object.fromEntries(EXTERNAL_AGENTS.map(agent=>[agent,string])));
export const probeEffortsSchema=schema(Object.fromEntries(EXTERNAL_AGENTS.map(agent=>[agent,EFFORT_SCHEMA])));
const appOnly={ui:{visibility:['app']}};
export const consoleTools=[
  {name:'open_console',title:'经纬',description:'打开「经纬 · Merid」多模协同编排工作台。',
    inputSchema:schema({tab:{type:'string',enum:consoleTabs},worktreePath}),_meta:{ui:{resourceUri:resource.uri},
      'openai/ui':{resourceUri:resource.uri,title:'经纬 · Merid',prefersBorder:false},
      'com.google.antigravity/ui':{entrypoints:['aux_pane','global'].map(type=>({type,title:'经纬'}))}}},
  {name:'app_console_state',description:'读取工作台快照。',inputSchema:schema({worktreePath,repoPath:string}),_meta:appOnly},
  {name:'app_console_action',description:'执行指定的工作台操作。',_meta:appOnly,inputSchema:schema({action:{type:'string',enum:actions},
    historyPage:{type:'integer',minimum:0,maximum:100000},panelRequest:string,panelReplies:{type:'array',maxItems:16,items:schema({id:string,state:string,until:{type:'integer'}})},panelView:string,panelBuild:string,panelVersion:string,panelDirty:{type:'boolean'},panelSelection:{type:'boolean'},panelReady:{type:'boolean'},
    draftAction:{type:'string',enum:['get','prepare','refresh','cancel','confirm','release']},folderName:string,
    text:{type:'string',maxLength:16384},method:string,pool:{type:'object'},snapshot:{type:'object'},requestId:string,
    budget:budgetSchema,reauthorize:{type:'boolean'},policy:{type:'object'},bill:{type:'object'},
    nodeId:string,turnId:string,acknowledged:{type:'boolean'},operation:{enum:['status','takeover','release','open']},version:{type:'integer',minimum:0},
    readIds:{type:'array',items:string,maxItems:200},muted:{type:'boolean'},
    list:{enum:['muted','learned']},op:{enum:['add','remove','toggle']},word:string,includeManual:{type:'boolean'},
    models:probeModelsSchema,agents:{type:'array',items:{type:'string',enum:PROBE_AGENTS}},repoPath:string,runId:string,sinceRunId:string,sinceVersion:{type:'integer',minimum:0},sinceStale:string,conversationId:string,taskHash:string,status:string,app:{enum:['all','agy','codex','claude','dsh']},range:{enum:['today','7d','30d']},page:{type:'integer',minimum:1},pageSize:{type:'integer',minimum:1,maximum:50},tzOffsetMinutes:{type:'integer',minimum:-840,maximum:840},includeExternal:{type:'boolean'},showExternalTitles:{type:'boolean'},
    source:{enum:['agy','codex','claude']},id:string,limit:{type:'integer',minimum:1,maximum:40},
    capturedAt:{type:'integer',minimum:1},modelIds:{type:'array',items:string,minItems:1,maxItems:500},
    refresh:{type:'boolean'},model:string,workflow:{type:'object'},goal:string,worktreePath,agent:string,scope:string,jobId:string,preset:string,stages:{type:'array'},trustLevel:{type:['string','null']},maxReviewRounds:{type:['integer','null']},expectedOverride:projectOverrideSchema,
    efforts:probeEffortsSchema,effort:EFFORT_SCHEMA,approvalId:string,lane:string,decision:{enum:['approve','reject','host']},reason:string,scopeKey:string,
    dryRun:{type:'boolean'},runAction:{enum:['preview','start']},visibility:{enum:WORKFLOW_VISIBILITIES},
    recommendation:recommendationSchema,confirmation:{enum:WORKFLOW_CONFIRMATIONS},previewId:string,desktopProjectId:string,
    candidate:schema({agent:string,model:string,effort:EFFORT_SCHEMA,costGuard:{enum:['ask','auto']}},['agent','model']),
    ir:{type:'object'},prompt:string,mode:string,slot:string,templateText:string,card:{type:'object'},actor:string,cardId:string,codexThreadId:string},['action'])},
];
actions.push('copy_clipboard','quick_review','quick_review_latest','quick_review_status','quota_accounts','quota_change','release_check','release_poll','release_snapshot','runtime_version_status','active_jobs_poll','codex_projects','desktop_projects','desktop_draft','zombie_cleanup','desktop_receipt');
actions.push('update_status','update_guide','update_check','update_preferences');
const channels=['codex','dsh','claude','codex_desktop'];
function viewJob(agent,row){
  const raw=typeof row.title==='string'&&row.title.trim()?row.title:typeof row.prompt==='string'?row.prompt:'';
  const first=(raw.split(/\r?\n/).find(l=>l.trim())||'').trim();
  const startedAt=Number.isFinite(row.started)?row.started:(typeof row.createdAt==='string'?Date.parse(row.createdAt)||null:null);
  const modelVal=typeof row.observedModel==='string'&&row.observedModel.trim()?row.observedModel.trim():typeof row.model==='string'&&row.model.trim()?row.model.trim():null;
  return {agent,jobId:row.jobId??row.id,scope:row.scope,status:row.status,
    ...(row.projectKey==null?{}:{projectKey:row.projectKey}),
    ...(agent==='claude'&&row.claudeMode==='background'?{claudeMode:'background',sessionState:row.sessionState}:{}),
    title:redact(first).slice(0,64)||'后台任务',
    slot:typeof row.slot==='string'&&row.slot.trim()?row.slot.trim():agent,
    model:modelVal,
    startedAt,
    canCancel:agent!=='codex_desktop'||Boolean(row.cancelSupported&&row.turnId)};
}
async function jobs(adapters={},home,keyFilter){
  const list=[];
  for(const agent of channels.slice(0,3))for(const row of adapters[agent]?.jobs?.rows?.values()??[]){
    if(row.status==='running')list.push(viewJob(agent,row));
  }
  for(const row of await adapters.desktop?.store?.activeTasks?.()??[])list.push(viewJob('codex_desktop',row));
  for(const row of adapters.agy?.jobs?.rows?.values()??[])if(row.status==='running')list.push(viewJob('gemini',row));
  const key=r=>`${r.agent}:${r.jobId}`, merged=new Map(list.map(r=>[key(r),r]));
  for(const r of await listActivities(home,{pruneExpired:false})){
    const row={...r,jobId:r.jobId||r.id};
    if(r.kind==='master')Object.assign(row,{canCancel:false,cancelHint:'请在宿主对话界面停止'});
    if(r.kind==='master'||!merged.has(key(row))||r.projectKey!=null)merged.set(key(row),{...merged.get(key(row)),...row});
  }
  return [...merged.values()]
    .filter(r=>keyFilter===undefined||r.projectKey==null||r.projectKey===keyFilter)
    .map(r=>keyFilter!==undefined&&r.projectKey==null?{...r,projectKnown:false}:r)
    .sort((a,b)=>(b.kind==='master')-(a.kind==='master'));
}
async function readDiff(path){
  if(typeof path!=='string'||!path.trim())throw Error('需要工作树路径');
  const {stat,paths}=await diff_stat(path);
  return {diffStat:stat.slice(0,16384),changedPaths:paths.slice(0,128).map(p=>p.slice(0,512)),truncated:stat.length>16384||paths.length>128||paths.some(p=>p.length>512)};
}
// Bound collections by serialized bytes, not just number of rows; leave editable configuration intact.
function page(rows,budget){
  const result=[]; for(const row of rows){const size=Buffer.byteLength(JSON.stringify(row))+1;if(size>budget)continue;result.push(row);budget-=size;} return result;
}
export function createConsoleHandler(rt){
  const ops=consoleOperations(rt,{appOnly:true,receiptHost:rt.receiptHost,previewOnly:rt.previewOnly});
  return async function handle(name,args){
    if(!args||typeof args!=='object'||Array.isArray(args)||Buffer.byteLength(JSON.stringify(args))>256*1024)throw Error('无效参数或请求过大');
    if(name==='app_console_action'){
      const {action,...params}=args;
      if(!actions.includes(action))throw Error('未知面板操作');
      if(action==='read_diff'){
        const diff=await readDiff(params.worktreePath);
        await recordRecentWorktree(rt.home,params.worktreePath).catch(()=>{});
        return redactData(diff);
      }
      if(action==='cancel_job'){
        const {agent,jobId,scope}=params;
        if(![...channels,'gemini'].includes(agent)||typeof jobId!=='string'||typeof scope!=='string')throw Error('需要通道、任务 ID 和作用域');
        const desktop=agent==='codex_desktop',adapter=desktop?rt.adapters.desktop:rt.adapters[agent==='gemini'?'agy':agent];
        const row=desktop?await adapter.store.get(jobId):adapter.jobs?.rows?.get(jobId);
        if(!row||row.scope!==scope||!(desktop?['submitted','running','needsInput']:['running']).includes(row.status))throw Error('任务不在运行或作用域不符');
        if(!viewJob(agent,row).canCancel)throw Error('当前传输不支持精确中断');
        return redactData(await adapter.cancel(scope,jobId));
      }
      // Run lookups hash the original conversation ID, not its redacted display label.
      // Probes validate the original model map and reject unsafe values before dispatch.
      const input=(action.startsWith('workflow_run_')||action==='workflow_run'||action==='desktop_draft'||action==='copy_clipboard')||action==='connectivity_probe'?params:redactData(params);
      if(!ops.has(action))throw Object.assign(Error('当前工作台不允许此操作'),{status:403});
      return redactData(await ops.get(action)(input));
    }
    const launcher=name==='open_console';
    if(Object.keys(args).some(k=>k!=='worktreePath'&&k!==(launcher?'tab':'repoPath'))||('tab' in args&&!consoleTabs.includes(args.tab)))throw Error('未知标签或参数');
    const repoPath=optionalRepoPath(args.repoPath);
    const [base,activeJobs,diffPreview,worktrees,latestAdvice,gitHookStatus]=await Promise.all([ops.get('state')(args),
      repoPath===undefined?jobs(rt.adapters,rt.home):pollActiveJobs(rt,{repoPath}).then(r=>r.jobs),
      args.worktreePath===undefined?null:readDiff(args.worktreePath).catch(e=>({error:e.message})),
      ops.get('recent_worktrees')({}).catch(()=>({items:[]})),ops.get('collab_advice_latest')({}),
      ops.get('git_hook_status')({repoPath:repoPath??args.worktreePath}).catch(()=>({status:'not_installed',hookPath:null,hooksDir:null}))]);
    const recentHistory=base.recentHistory??(activeJobs.length?[]:(await ops.get('history_query')({pageSize:3})).rows);
    const result=redactData({...base,capabilities:[...base.capabilities,'read_diff','cancel_job'],latestAdvice,gitHookStatus,recentHistory,recentWorktrees:page(worktrees.items??[],12*1024),handoffCards:page(base.handoffCards.slice().reverse(),64*1024),activeJobs:page(activeJobs,48*1024),diffPreview,
      ...(launcher?{tab:args.tab??'pipeline'}:{})});
    if(Buffer.byteLength(JSON.stringify(result))>512*1024)throw Error('工作台快照过大，请缩小配置');
    return result;
  };
}

export async function pollActiveJobs(rt,{repoPath}={}){
  const keyFilter=(await projectKey(optionalRepoPath(repoPath)))??undefined;
  return {jobs:page(redactData(await jobs(rt.adapters,rt.home,keyFilter)),48*1024),checkedAt:Date.now()};
}
