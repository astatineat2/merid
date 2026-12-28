import {registerQuickReview} from './quick-review.mjs';
import {projectDraft} from './project-draft.mjs';
import {createReceiptReader} from './desktop-audit.mjs';
import {registerUpdateOperations} from './update-operations.mjs';
import {registerCenter} from './quota-center.mjs';
import {registerSubscriptionOperations} from './subscriptions.mjs';
import {registerBudgetOperations,withBudgetContext} from './budget-control.mjs';
import {modelDiagnostics,testOneModel,importProviderModels} from '../core/model-diagnostics.mjs';
import {readNotices,updateNotices} from '../core/workflow-notices.mjs';
import {pollActiveJobs} from './app-console.mjs';
import {projectKey,optionalRepoPath} from '../core/project-settings.mjs';
import {discoverCodexProjects} from '../core/codex-projects.mjs';
import {cleanupZombies} from '../core/zombie-cleanup.mjs';
import {handleFailoverAction} from '../core/failover-policy.mjs';
import {extractWorkflowModels} from '../core/effort.mjs';
import {PROBE_AGENTS,validateProbeModelMap,readConnectivityStatus,probeConnectivity,resolveEffectiveLanes} from '../core/agent-availability.mjs';
import {getWorkflowRun, listWorkflowRuns, pollWorkflowRun} from '../core/workflow-run.mjs';
import {getGitHookStatus} from '../core/git-guard.mjs';
import {readLexicon,updateLexicon,resetLexicon} from '../core/collab-lexicon.mjs';
import {readLatestAdvice,restoreTaskAdvice} from '../core/collab-advisor.mjs';
import {mkdir,mkdtempDisposable,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {compilePrompt} from '../core/prompt-compiler.mjs';
import {mergeProbeModels,antigravityCatalog,isConcreteModelId,discoverModelCatalog,readCachedModelCatalog,saveCustomModel} from '../core/model-discovery.mjs';
import {WORKFLOW_PRESETS,normalizeWorkflow,validateAssignment,normalizeFallback,compileWorkflowPlan,describeHostClient} from '../core/workflow-engine.mjs';
import {redactData} from '../core/redactor.mjs';
import {foldStages} from '../core/pipeline-engine.mjs';
import {safeId,withLock} from '../core/task-store.mjs';

import {createTelemetry} from '../core/usage-telemetry.mjs';
import {extractConversationExcerpt,listRecentConversations,listRecentWorktrees} from '../core/workspace-conversations.mjs';
import {generateHandoffDraft} from '../core/handoff-draft.mjs';
const refreshingCatalogs = new Set();
const agents = ['codex', 'claude', 'dsh', 'gemini'];
const fault = (status, message) => Object.assign(new Error(message), { status });
function requireValue(ok, message) { if (!ok) throw fault(400, message); }
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
function fields(body, allowed) {
  requireValue(object(body) && Object.keys(body).every(k => allowed.includes(k)), '未知字段或无效 JSON 对象');
}
function validatePipeline(a) {
  if ('preset' in a) requireValue(['p1','p2','p3'].includes(a.preset), '未知预设');
  if ('trustLevel' in a) requireValue(['L1','L2','L3'].includes(a.trustLevel), '无效自主权');
  if ('maxReviewRounds' in a) requireValue(Number.isInteger(a.maxReviewRounds) && a.maxReviewRounds >= 1 && a.maxReviewRounds <= 5, '审查轮数须为 1–5');
  if ('stages' in a) {
    requireValue(Array.isArray(a.stages), '无效阶段列表');
    for (const s of a.stages) {
      fields(s, ['slot','agent','onUnavailable','owned_paths','forbidden_paths']);
      requireValue(agents.includes(s.agent), '无效员工'); safeId(s.slot);
      requireValue(!('onUnavailable' in s) || s.onUnavailable === 'stop_and_ask', '不可用时必须停下询问');
      for (const k of ['owned_paths','forbidden_paths']) if (k in s) requireValue(Array.isArray(s[k]) && s[k].every(p => typeof p === 'string'), '无效路径列表');
    }
    foldStages(a.stages);
  }
}
function validateSelector(a) {
  requireValue(agents.includes(a.agent), '无效员工');
  if (a.slot != null && a.slot !== '') safeId(a.slot);
  if ('mode' in a) requireValue(['append','override'].includes(a.mode), '无效模板模式');
  if ('templateText' in a) requireValue(typeof a.templateText === 'string', '无效模板文本');
}
async function optionalFile(path) {
  try { return await readFile(path,'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}
// V1 writes the mode alongside the template. Keep slot-before-agent resolution on reload.
async function storedTemplate(rt, agent, slot) {
  if (rt.configDir) for (const name of [...(slot ? [`${agent}.${slot}`] : []), agent]) {
    const file = join(rt.configDir,'prompts',name + '.md');
    const text = await optionalFile(file);
    if (text !== undefined) {
      const meta = await optionalFile(file + '.meta.json');
      return { templateText:text.trimEnd(), mode:meta && JSON.parse(meta).mode === 'override' ? 'override' : 'append' };
    }
  }
  return { templateText:'', mode:'append' };
}
async function preview(rt, a) {
  if (!('templateText' in a)) {
    // 'index' is reserved by V1 safeId (cannot be saved as a slot template).
    // Avoid V1's implicit 'execute' slot shadowing the agent-wide editor.
    const slot = a.slot || 'index';
    const stored = await storedTemplate(rt, a.agent, a.slot);
    const result = await rt.callTool('agent_orchestrate', { ...a, slot, mode:a.mode ?? stored.mode, action:'prompt_preview' });
    return { ...stored, ...result };
  }
  // V1's compiler reads files. Isolate each unsaved draft, never swap a live template.
  const parent = process.env.TEMP || process.env.TMPDIR || process.env.TMP || '/tmp';
  const tmp = await mkdtempDisposable(join(parent, 'v2-preview-'));
  try {
    const dir = join(tmp.path, 'prompts'); await mkdir(dir);
    await writeFile(join(dir, `${a.agent}.md`), a.templateText, {mode:0o600});
    return await compilePrompt({agent:a.agent, slot:a.slot || 'execute', mode:a.mode, configDir:tmp.path,
      ir:a.ir ?? {goal:a.prompt || 'Example goal',scope:['src/'],forbidden:['.env'],rejected:[],acceptance:['npm test'],context:''}});
  } finally { await tmp.remove(); }
}
export function collectActiveJobIds(adapters) {
  const ids=new Set();
  for(const name of ['codex','claude','dsh','agy']){
    for(const [id,row] of adapters?.[name]?.jobs?.rows??[])if(row.status==='running')ids.add(row.jobId??id);
  }
  return ids;
}
export function consoleOperations(rt,{appOnly=false,receiptHost,previewOnly=false,webEntry='web'}={}) {
  const execute = async (action, args = {}) => rt.callTool('agent_orchestrate', {...args, action});
  const control = (action, args = {}) => rt.callTool('codex_worker_control',{...args, action});
  const withAgy=antigravityCatalog(receiptHost?null:rt.adapters?.agy);
  async function refreshDirectory(channels){
    const base=discoverModelCatalog({stateHome:rt.home,telemetryHome,channels,adapters:rt.adapters,refresh:channels.includes('codex')});
    const agy=channels.includes('gemini')?readCachedModelCatalog(rt.home).then(c=>withAgy(c.agents,true)):null;
    const [result]=await Promise.all([base,agy]);
    return result;
  }
  let health, until = 0;
  function cachedHealth() {
    if (!health || Date.now() >= until) {
      until = Infinity;
      health = execute('health').then(v => { until = Date.now()+15000; return v; }, e => { health = null; throw e; });
    }
    return health;
  }
  const operations = new Map();
  registerUpdateOperations(operations,rt,{receiptHost,previewOnly});
  const post = (name, allowed, fn) => operations.set(name, a => { fields(a,allowed); return fn(a); });
  post('copy_clipboard',['text'],async ({text})=>{
    requireValue(typeof text==='string' && text.length<=16384,'复制内容必须是最多 16384 字符的文本');
    try { return {copied:await rt.copyClipboard?.(text)===true}; }
    catch { return {copied:false}; }
  });
  if(!receiptHost)registerQuickReview(rt,post);
  registerBudgetOperations(rt,post);
  registerSubscriptionOperations(rt,post);
  registerCenter(rt,post);
  const runtimeVersion=async()=>rt.getRuntimeDrift?rt.getRuntimeDrift():{drifted:false,startedHead:null,currentHead:null,changedFiles:[],checkedAt:Date.now(),message:null};
  post('runtime_version_status',[],runtimeVersion);
  if(rt.releasePoll&&!receiptHost){
    post('release_poll',appOnly?['panelView','panelReady','panelDirty']:['panelView'],async a=>{
      const items=await rt.releasePoll(a.panelView);
      // MCP Apps validates structuredContent as an object. Older clients and web use arrays.
      if(!appOnly||typeof a.panelReady!=='boolean'||typeof a.panelDirty!=='boolean')return items;
      const recheck=rt.recheckView===a.panelView;
      if(recheck)rt.recheckView=null;
      return {items,recheck};
    });
    post('release_snapshot',['repoPath'],async a=>{
      const repoPath=optionalRepoPath(a.repoPath);
      const {pipeline,source,projectSettingsSource,projectOverride}=await execute('get_pipeline',repoPath?{repoPath}:{});
      const catalog=await readCachedModelCatalog(rt.home);
      return redactData({pipeline,workflow:normalizeWorkflow(pipeline.workflow),pipelineSource:projectSettingsSource??source,
        projectOverride,modelCatalog:await withAgy(catalog.agents,true)});
    });
  }
  if(rt.releaseCheck&&!receiptHost)post('release_check',['panelView','panelBuild','panelVersion','panelDirty','panelSelection','panelReady','repoPath','historyPage','panelRequest','panelReplies'],async a=>{
    if(typeof a.panelDirty!=='boolean'||typeof a.panelSelection!=='boolean'||!a.panelView||
       ('panelReady' in a&&typeof a.panelReady!=='boolean'))throw Error('需要面板状态');
    return rt.releaseCheck({entry:appOnly?undefined:webEntry,view:a.panelView,
      panelReady:appOnly?a.panelReady:undefined,repoPath:optionalRepoPath(a.repoPath),
      historyPage:a.historyPage,request:a.panelRequest,replies:a.panelReplies,refreshable:Array.isArray(a.panelReplies),
      panel:{version:a.panelVersion,build:a.panelBuild},draft:a.panelDirty,selection:a.panelSelection,
      jobs:collectActiveJobIds(rt.adapters).size});
  });
  post('active_jobs_poll',['repoPath'],a=>pollActiveJobs(rt,a));
  post('project_list',[],()=>execute('project_list'));
  post('desktop_draft',['draftAction','acknowledged','repoPath','conversationId','id','folderName','goal','visibility',
    'trustLevel','recommendation','previewId'],args=>projectDraft(rt,args));
  post('desktop_projects',[],()=>rt.callTool('codex_desktop',{action:'projects'}));
  post('codex_projects',[],async()=>{
    const local=await discoverCodexProjects({home:rt.config?.telemetryHome});
    if(!rt.desktopProbeEnabled)return {...local,nativeAvailable:false,nativeProjects:[],nativeReason:'桌面通道 B（仅 Windows，实验性）未开启自动探测'};
    try{
      return {...local,nativeAvailable:true,nativeProjects:await rt.desktopClient.workflowProjects()};
    }catch(e){
      return {...local,nativeAvailable:false,nativeProjects:[],nativeReason:e.message};
    }
  });
  post('zombie_cleanup',['dryRun'],a=>{
    requireValue(a.dryRun===undefined||typeof a.dryRun==='boolean','dryRun must be boolean');
    return cleanupZombies(rt.home,a);
  });
  const lease=async repoPath=>({projectKey:await projectKey(repoPath),activeJobIds:collectActiveJobIds(rt.adapters)});
  const optStr=(v,max,msg)=>{if(v!==undefined&&v!==null)requireValue(typeof v==='string'&&v.length<=max,msg)};
  // Translate workflow validation errors at the input boundary, not filesystem errors.
  const checked=fn=>value=>{try{return fn(value)}catch(e){throw fault(400,e.message)}};
  const validators={validateAssignment:checked(validateAssignment),normalizeFallback:checked(normalizeFallback)};
  for(const [action,allowed] of Object.entries({failover_status:['repoPath'],failover_restore_primary:['agent','model','effort','repoPath'],
    failover_decide:['approvalId','lane','decision','candidate','reason','scopeKey','repoPath']})){
    operations.set(action,async(a={})=>{
      fields(a,allowed);
      for(const k of allowed)if(k!=='candidate'&&k in a)requireValue(typeof a[k]==='string',`无效字段：${k}`);
      if('approvalId' in a)requireValue(a.approvalId.trim(),'无效待确认记录 ID');
      if(a.repoPath!==undefined)return execute(action,a);
      const {pipeline}=await execute('get_pipeline');
      return handleFailoverAction(rt.home,normalizeWorkflow(pipeline.workflow),{action,...a},validators);
    });
  }
  post('workflow_notices',['repoPath'],async a=>readNotices(rt.home,(await projectKey(a.repoPath))??'@global'));
  post('workflow_notice_update',['repoPath','readIds','muted'],async a=>{
    const {repoPath,...change}=a;
    requireValue(change.readIds!==undefined||change.muted!==undefined,'缺少通知操作');
    if('muted' in change)requireValue(typeof change.muted==='boolean','无效静音选项');
    if('readIds' in change)requireValue(Array.isArray(change.readIds)&&change.readIds.length<=200&&
      change.readIds.every(x=>typeof x==='string'&&x.length>0&&x.length<=256),'无效通知编号');
    return updateNotices(rt.home,(await projectKey(repoPath))??'@global',change);
  });
  post('desktop_control',['conversationId','repoPath','runId','nodeId','operation','version','acknowledged'],a=>execute('desktop_control',a));
  post('desktop_receipt',['conversationId','repoPath','runId','nodeId','jobId','turnId'],createReceiptReader(rt,receiptHost));
  post('workflow_run',['runAction','conversationId','repoPath','goal','workflow','visibility','trustLevel','maxReviewRounds',
    'desktopProjectId','confirmation','previewId','recommendation'],a=>{
    requireValue(a.runAction==='preview'||a.runAction==='start','工作台仅支持工作流预览和启动登记');
    requireValue(typeof a.conversationId==='string'&&a.conversationId.trim(),'需要工作流会话 ID');
    return execute('workflow_run',{...a,...(rt.config?.controllerHandoff===true&&a.runAction==='start'&&a.visibility==='background'?{handoff:true}:{}),runAction:a.runAction==='start'&&a.confirmation===undefined?'preview':a.runAction});
  });
  post('workflow_run_poll',['conversationId','runId','sinceRunId','sinceVersion','sinceStale','repoPath'],async a=>{
    optStr(a.conversationId,256,'无效对话 ID');optStr(a.runId,128,'无效运行 ID');optStr(a.sinceRunId,128,'无效运行 ID');optStr(a.sinceStale,256,'无效状态标记');
    if(a.sinceVersion!==undefined&&a.sinceVersion!==null)requireValue(Number.isInteger(a.sinceVersion)&&a.sinceVersion>=0,'无效版本号');
    return pollWorkflowRun(rt.home,{...a,...await lease(a.repoPath)});
  });
  post('workflow_run_get',['runId','conversationId','repoPath'],async a=>{
    requireValue(typeof a.runId==='string'&&a.runId.trim()&&a.runId.length<=128,'无效运行 ID');
    optStr(a.conversationId,256,'无效对话 ID');
    return {run:await getWorkflowRun(rt.home,a.runId,{conversationId:a.conversationId??null,...await lease(a.repoPath)})};
  });
  post('model_performance',['repoPath'],a=>execute('model_performance',a));
  post('workflow_run_list',['conversationId','limit','repoPath'],async a=>{
    optStr(a.conversationId,256,'无效对话 ID');
    if(a.limit!==undefined)requireValue(Number.isInteger(a.limit)&&a.limit>=1&&a.limit<=20,'无效条数');
    return {runs:await listWorkflowRuns(rt.home,{...a,...await lease(a.repoPath)})};
  });
  const telemetry=createTelemetry({stateHome:rt.home,home:rt.config?.telemetryHome,configDir:rt.configDir});
  const telemetryHome=rt.config?.telemetryHome;
  if(appOnly===true){
    post('collab_lexicon_get',[],()=>readLexicon(rt.home));
    post('collab_lexicon_update',['list','op','word'],a=>updateLexicon(rt.home,a));
    post('collab_lexicon_reset',['includeManual'],a=>resetLexicon(rt.home,a));
    post('collab_advice_latest',['conversationId'],a=>readLatestAdvice(rt.home,a.conversationId));
    post('collab_dismiss',['conversationId','taskHash'],a=>execute('collab_advice',{...a,decision:'w0'}));
    post('collab_restore',['conversationId','taskHash'],a=>restoreTaskAdvice(rt.home,a));
    post('git_hook_status',['repoPath'],async a=>redactData(await getGitHookStatus(a.repoPath??process.cwd())));
    for(const action of ['install_git_hook','route_check'])post(action,['repoPath'],a=>execute(action,a));
  }
  post('history_query',['agent','status','includeExternal','showExternalTitles','page','pageSize','repoPath'],telemetry.history);
  post('usage_query',['range','app','scope','tzOffsetMinutes','page','pageSize'],telemetry.usage);
  post('recent_worktrees',[],async()=>({items:await listRecentWorktrees({home:telemetryHome,stateHome:rt.home})}));
  post('recent_conversations',['limit'],async a=>{
    if(a.limit!==undefined&&(!Number.isInteger(a.limit)||a.limit<1||a.limit>40))throw fault(400,'无效条数');
    return {items:await listRecentConversations({home:telemetryHome,limit:a.limit??20})};
  });
  post('handoff_ai_draft',['source','id','agent'],async a=>{
    const extracted=await extractConversationExcerpt({home:telemetryHome,source:a.source,id:a.id});
    const h=await cachedHealth().catch(()=>null);
    const {agentAvailability}=await readConnectivityStatus(rt.home,h);
    return generateHandoffDraft({...extracted,adapters:rt.adapters,health:h,availability:agentAvailability,agent:a.agent});
  });
  post('connectivity_probe',['agents','models','efforts'],async a=>{
    const overrides=validateProbeModelMap(a.models),effortOverrides=validateProbeModelMap(a.efforts);
    const {pipeline}=await execute('get_pipeline');
    const defaults=extractWorkflowModels(normalizeWorkflow(pipeline.workflow),isConcreteModelId);
    for(const [agent,model] of Object.entries(overrides)) {
      const requested=typeof model==='string'?model.trim():model;
      if((requested||'auto')!==(defaults.models[agent]??'auto'))delete defaults.efforts[agent];
    }
    const options={agents:a.agents,models:{...defaults.models,...overrides},efforts:{...defaults.efforts,...effortOverrides}};
    const channels=options.agents??['codex','claude','dsh'];
    requireValue(Array.isArray(channels)&&channels.length&&channels.every(a=>PROBE_AGENTS.includes(a)),'无效测试渠道');
    const test=async()=>{
      const directory=refreshDirectory(channels).catch(()=>null);
      const probe=appOnly?await execute('connectivity_probe',options):
        await probeConnectivity({home:rt.home,adapters:rt.adapters,health:await cachedHealth(),...options});
      const snapshot=await directory;
      const catalog=await mergeProbeModels(rt.home,probe.results).catch(()=>snapshot);
      return catalog?{...probe,modelCatalog:await withAgy(catalog.agents,false,true)}:probe;
    };
    if(!rt.home)return test();
    try{return await withLock(join(rt.home,'panel-probe.lock'),test,{waitMs:0,ttlMs:180000})}
    catch(e){if(e.name==='LockBusyError')throw Error('已有窗口正在测试，请稍后查看结果');throw e}
  });
  post('model_diagnostics',['agent'],a=>modelDiagnostics(rt,a));
  post('model_provider_import',['agent','modelIds','capturedAt'],a=>importProviderModels(rt.home,a));
  post('model_probe',['agent','model','acknowledged','budget','repoPath'],a=>withBudgetContext(a,()=>testOneModel(rt,a)));
  post('model_catalog',['refresh'],async a=>{
    if ('refresh' in a) requireValue(typeof a.refresh==='boolean','无效刷新参数');
    const c=a.refresh?await refreshDirectory(['codex','gemini','dsh','claude']):
      await discoverModelCatalog({stateHome:rt.home,telemetryHome});
    return {modelCatalog:await withAgy(c.agents,false,!!a.refresh),refreshedAt:c.refreshedAt,stale:c.cliRefreshed===false,cliRefreshed:c.cliRefreshed};
  });
  post('save_custom_model',['agent','model'],async a=>{
    const c=await saveCustomModel(rt.home,{agent:a.agent,model:a.model});
    return {modelCatalog:await withAgy(c.agents),customModels:c.customModels};
  });
  operations.set('state', async (args={}) => {
    const selected=optionalRepoPath(args.repoPath),project=selected===undefined?{}:{repoPath:selected};
    const repoPath=selected??(typeof args?.worktreePath==='string'&&args.worktreePath.trim()?args.worktreePath.trim():(appOnly===true?process.cwd():undefined));
    const [{pipeline,source,projectSettingsSource,workflowOverride,projectOverride}, {cards}, weeklyReview, health, catalog, collabLexicon, history] = await Promise.all([execute('get_pipeline',project), execute('handoff_list',project), control('weekly_review',repoPath?{repoPath}:{}), cachedHealth(), readCachedModelCatalog(rt.home).then(async c=>({...c,agents:await withAgy(c.agents)})), appOnly===true?readLexicon(rt.home):null,
      selected===undefined?null:telemetry.history({repoPath:selected,pageSize:3}).catch(()=>({rows:[]}))]);
    const workflow=normalizeWorkflow(pipeline.workflow),{connectivity,agentAvailability}=await readConnectivityStatus(rt.home,health);
    if (appOnly && catalog.stale && !refreshingCatalogs.has(rt.home)) {
      refreshingCatalogs.add(rt.home);
      void discoverModelCatalog({stateHome:rt.home,telemetryHome,refresh:false})
        .catch(()=>{}).finally(()=>refreshingCatalogs.delete(rt.home));
    }
    const runtimeDrift=await runtimeVersion().catch(()=>({drifted:false,changedFiles:[]}));
    const hostInfo=rt.hostClient??describeHostClient(null);
    // A local app panel may receive a live controller binding from the host.
    // A standalone console cannot infer its caller from earlier runs or advice.
    const controllerConversationId=appOnly && hostInfo.kind==='codex' && rt.desktopClient?.controllerTurnId
      ? rt.desktopClient.controllerThreadId??null : null;
    const candidate=rt.config?.controllerHandoff===true?rt.config.controllerCandidate:null;
    const nativeHost=hostInfo.kind==='antigravity'||(hostInfo.kind==='codex'&&rt.toolListNotifications===true&&rt.supportsMcpApps===true);
    return redactData({...(rt.reviewTrial?{reviewTrial:rt.reviewTrial}:{}),controllerConversationId,...(typeof candidate==='string'&&/^[a-f0-9-]{36}$/i.test(candidate)?{controllerCandidate:candidate}:{}),runtime:health.runtime,runtimeDrift,capabilities:[...operations.keys()],...(appOnly===true?{collabLexicon,autoVersionCheck:nativeHost,nativeHandoff:rt.managed===true&&nativeHost}:{}),hostInfo,pipeline, pipelineSource:projectSettingsSource??source, ...(selected!==undefined?{workflowOverride:workflowOverride??{},projectOverride:projectOverride??{},recentHistory:history.rows}:{}), workflow,connectivity,agentAvailability,effectiveLanes:resolveEffectiveLanes(workflow,agentAvailability), workflowPresets:WORKFLOW_PRESETS, modelCatalog:catalog.agents, modelCatalogMeta:{refreshedAt:catalog.refreshedAt,stale:catalog.stale}, handoffCards:cards, weeklyReview, health});
  });
  operations.set('quota', async () => {
    try {
      const {quota} = await control('quota');
      if (quota?.rateLimits?.primary || quota?.rateLimits?.secondary) return {available:true, quota};
      return {available:false,reason:'通道 A 未报告限额窗口'};
    } catch { return {available:false,reason:'无法读取额度，请检查 Codex CLI、登录状态及 app-server'}; }
  });
  post('update_pipeline',['preset','trustLevel','maxReviewRounds','stages'], a => {
    requireValue(a.trustLevel!==null&&a.maxReviewRounds!==null,'null 仅用于清除项目设置覆盖');
    validatePipeline(a); return execute('update_pipeline',a);
  });
  post('update_workflow',['workflow','trustLevel','maxReviewRounds','repoPath','expectedOverride'],a=>execute('update_workflow',a));
  post('workflow_dry_run',['workflow','goal','prompt','trustLevel','maxReviewRounds','repoPath','visibility'],async a=>{
    if(a.repoPath!==undefined||a.visibility!==undefined)return execute('workflow_dry_run',a);
    const [{pipeline},health]=await Promise.all([execute('get_pipeline'),cachedHealth()]);
    const {agentAvailability}=await readConnectivityStatus(rt.home,health);
    const {workflow=pipeline.workflow,trustLevel=pipeline.trustLevel,maxReviewRounds=pipeline.maxReviewRounds}=a;
    return compileWorkflowPlan(workflow,{goal:a.goal??a.prompt,trustLevel,maxReviewRounds,configDir:rt.configDir,availability:agentAvailability,hostInfo:rt.hostClient??describeHostClient(null)});
  });
  post('dry_run',['preset','stages','ir','prompt','mode'], async a => {
    validatePipeline(a);
    const result = await execute('dry_run',a);
    // V1 accepts one mode per dry_run; apply saved per-template overrides to their own groups only.
    if (!a.mode && rt.configDir) for (const g of result.groups) {
      const slot = g.slots[0];
      if (g.source && (await storedTemplate(rt,g.agent,slot)).mode === 'override') {
        Object.assign(g,await execute('prompt_preview',{agent:g.agent,slot,mode:'override',ir:a.ir ?? {goal:a.prompt || 'Preview task'}}));
      }
    }
    return result;
  });
  post('prompt_preview',['agent','slot','mode','ir','prompt','templateText'], a => { validateSelector(a); return preview(rt,a); });
  post('prompt_save',['agent','slot','mode','templateText'], async a => {
    validateSelector(a); requireValue(a.templateText?.trim(), '模板不能为空');
    // Reject un-compilable drafts (including unknown placeholders) before touching live files.
    await preview(rt,a); return execute('prompt_save',a);
  });
  post('prompt_reset',['agent','slot'], a => { validateSelector(a); return execute('prompt_reset',a); });
  post('handoff_publish',['card','actor','codexThreadId','repoPath'], a => execute('handoff_publish',a));
  for (const action of ['claim','complete']) post('handoff_'+action,['cardId','actor','repoPath'], a => execute('handoff_'+action,a));
  return operations;
}

