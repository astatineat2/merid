import {mountQuickReview} from './quick-review.js';
import {mountActivation} from './activation.js';
import {mountRelease} from './release.js';
import {mountUpdate} from './update.js';
import {mountReports} from './reports.js';
import {mountWorkflow} from './workflow.js';
import {mountNotices} from './notices.js';
import {mountMonitor} from './monitor.js';
import {mountAgentStatus} from './agent-status.js';
import {mountLaunch,normalizeProjectPath} from './launch.js';
import {consoleShortcut,projectArgs,rememberProject,restoreProject,handoffCardArgs,refreshCleanSettings} from './project-ui.js';
import {copyTextWithFallback,fmtDuration,fmtTime,emptyState,statusPill} from './ui.js';
import {createModelPicker,closeActiveModelPicker,isModelPickerSaving} from './model-picker.js';
import {mountModelDiagnostics} from './model-diagnostics.js';
export function boot(transport){
  const {request,poll:pollRequest}=transport;
  const web=transport.mode==='web';
  const actor=web?'web-console':'mcp-app';
  let capabilities=new Set();
  const can=action=>capabilities.has(action);
  let repoPath='',projectVersion=0,projects=[],switching=false;
  let catalogSeq=0;
  const accepted=new Map();
  async function ordered(response,scope,passive=false){
    const seq=++catalogSeq,s=await response;
    if(!s?.modelCatalog)return s;
    const next={...s.modelCatalog};
    for(const [agent,value] of Object.entries(next)){
      const prior=accepted.get(agent);
      if(prior&&(!scope.includes(agent)||(passive?prior.seq:prior.direct)>seq))next[agent]=prior.value;
      else accepted.set(agent,{seq:Math.max(seq,prior?.seq??0),direct:passive?(prior?.direct??0):seq,value});
    }
    return {...s,modelCatalog:next};
  }
  const api=(action,params={})=>{
    if(action==='copy_clipboard'&&!can(action))return Promise.resolve({copied:false});
    const result=request('app_console_action',{action,...projectArgs(action,params,repoPath)});
    if(action==='connectivity_probe')return ordered(result,params.agents??['codex','claude','dsh']);
    if(['model_catalog','release_snapshot','save_custom_model'].includes(action))return ordered(result,workers,action==='release_snapshot');
    return result;
  };
  const poll=args=>pollRequest(projectArgs(args.action,args,repoPath));
  const stateRequest=(path,project=repoPath)=>ordered(request('app_console_state',projectArgs('state',path?{worktreePath:path}:{},project)),workers,true);
  let connected=false,reviewTrial=null;
  const $ = id => document.getElementById(id);
  const workers=['gemini','codex','dsh','claude'];
  const keys={goal:'目标',decisions_and_rejections:'决策与否决',anchors:'锚点',blockers:'阻碍',next_action:'下一步'};
  const lines=s=>s.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  const node=(tag,text)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;return e};
  const button=(s,fn)=>{const b=node('button',s);b.onclick=fn;return b};
  const label=(name,control)=>{const l=node('label',name);l.append(control);return l};
  let noticeTimer;
  const message=(s,error=false)=>{const n=$('notice');n.textContent=s;n.classList.toggle('warn',error);clearTimeout(noticeTimer);if(s)noticeTimer=setTimeout(()=>{n.textContent=''},error?9000:4000)};
  $('notice').onclick=()=>{clearTimeout(noticeTimer);$('notice').textContent=''};
  function action(id,fn){$(id).onclick=async()=>{const b=$(id);b.disabled=true;try{await fn()}catch(e){message(e.message,true)}finally{b.disabled=false}}}
  function latest(fn,displayError){let seq=0,timer;return(delay=180)=>{const n=++seq;clearTimeout(timer);timer=setTimeout(async()=>{try{await fn(()=>n===seq)}catch(e){if(n===seq)displayError(e.message)}},delay)}}

  const HELP={
    workflow:{title:'阵型与自主权 · 使用指南',intro:'决定一次任务有几个模型参与、彼此怎么协作，以及哪些关键节点必须停下来问你。',bullets:[
      '日常开发：主控单出方案后直接派活给实现模型，最快最省额度。',
      '标准开发：主控与协同顾问各自独立盲写方案，主控逐条对比合成后再请你拍板。',
      '双协同顾问（三方案并行）：主控 + 两位协同顾问三路独立盲写，适合探索重大架构方案。',
      '完整研发 · 监督顾问：双脑合成方案后，由监督顾问在「拍板前」挑盲点与查可行性（默认 1 轮，首轮分歧多时向你申请加轮，最高 3 轮）。',
      '自主权 L1（每步问你）/ L2（拍板与合并问你，默认）/ L3（非高危自动推进）；自主权只影响是否先问你，不影响提交审查门槛。',
      '通过「主动建议协同」6 档滑块（从不 / 低 / 中 / 高 / 特高 / 总是）调节建议频率，并可展开「冷却与词库」微调冷却分钟/轮次及查看自动学习/静音的关键词；未经你同意绝不私自调用外部模型。'
    ]},
    lanes:{title:'岗位与协作顺序 · 使用指南',intro:'每一列代表固定岗位，列头可随时换员工与模型型号，下方方块按时间顺序执行。',bullets:[
      '列 0（我）：你的提需求与拍板节点。',
      '列 1（主控岗位）：跟随当前宿主（动态识别 Antigravity / Claude Code / Codex），主窗口模型由聊天框底部决定；非主控岗位选「主控兼任 · 子代理档位」时可挑 pro / flash / flash_lite 等子代理档位（跨宿主自动映射），独立进程请选「Antigravity CLI（agy）」。',
      '模型输入框同时支持下拉选预设型号和手动键入未来新型号；点击任意中文方块可在下方直接改标题、职责或为后端指定独立覆盖模型。',
      '勾选每行左侧复选框可临时开关「多路各出一份」「人工确认」「设计互审」「开发派活」等阶段。'
    ]},
    rail:{title:'交付横轨 · 使用指南',intro:'当代码写完并且主控读改动、跑完测试后，按勾选的环节依次推进交付。',bullets:[
      '纯本地开发仓库建议只勾选「独立代码审查」「自动检查」「合并」。',
      '「独立代码审查」支持按「超额或改核心文件时（默认）」或「每次提交都审」触发；点击「安装提交钩子」即可在当前仓库启用 commit-msg 客观卡点（兼容已有钩子）。',
      '「合并」与「发布」在 L1/L2 下强制先问再干，绝不静默推生产。'
    ]},
    usage:{title:'用量统计 · 口径说明',intro:'只读本机记录；没有记录不代表没有使用。不调模型，不连接计费服务。',bullets:[
      '统计口径：「全部本机」统计本机所有工具会话；「仅本插件任务」统计经由经纬派发的 Codex / Claude / DSH 任务以及驱动这些任务的主控 Antigravity 对话消耗，不混入外部个人闲聊或独立桌宠会话。',
      '真实消耗 Tokens = 新增输入 + 写入缓存 + 输出。读取缓存不计入真实消耗；推理量已包含在输出中，不再加一次。',
      '缓存命中率 = 缓存读取 ÷（新增输入 + 缓存读取 + 缓存写入）。分母为零时显示 0%。',
      '每个应用在所选时段只采用一个来源：优先 CC Switch 账本；无覆盖时读取 Codex 或 Claude 本机日志，不跨来源相加。',
      '成本优先取账本金额；缺失时按项目价格、CC Switch 价格、内置价格依次估算。未知价显示未定价，总成本只累加已知金额，不代表账单。',
      '按当前本地时区分桶，当天按小时，其余按自然日。重复查询缓存 15 秒；表格翻页不改变汇总口径。'
    ]},
    dryrun:{title:'流程彩排 · 使用指南',intro:'“纸上空跑排演”——只计算流程与拼装提示词，不调用任何大模型，不消耗额度。',bullets:[
      '输入一句测试目标，先看基础路线的调用数、暂停数与体检，再按需展开底部的提示词和原始数据。',
      '用来确认：顾问确实看不到主控草稿、监督审查确实排在拍板前、高危交付步骤确实标记了 askFirst。'
    ]},
    promptlab:{title:'Prompt 实验室（编辑模板）· 使用指南',intro:'给 Codex、Claude、DSH 或 Gemini 定制专属工作习惯，相当于写给某个 AI 员工的岗位守则。',bullets:[
      '追加（append，推荐）：保留系统默认安全守则，在末尾补充你的个人偏好（如“始终用中文汇报”“优先补齐边界单测”）。',
      '覆盖（override）：完全替换该员工模板，正文必须包含 {{goal}} 占位符。',
      '槽位留空表示对该员工所有任务生效；填槽位名（如 review / backend）则仅对该岗位生效。改坏了点「恢复默认」随时还原。'
    ]},
    compiled:{title:'实时编译预览 · 使用指南',intro:'展示套用你左侧模板后，最终真正发给该 AI 员工的完整提示词文本。',bullets:[
      '内置 6 字段标准结构（目标 / 范围 / 禁区 / 否决项 / 验收标准 / 上下文），且自动经过敏感密钥脱敏。',
      '预览纯本地计算，不会触发真实模型调用。'
    ]},
    jobs:{title:'运行中任务与一键急停 · 使用指南',intro:'集中显示当前后台正在运行的外部 AI 任务，发现方向跑偏可立即精准刹车。',bullets:[
      '通道 A（Codex CLI）、Claude Code CLI、DSH 均支持按作用域与任务 ID 精确一键急停。',
      '通道 B（Codex 桌面版窗口任务）受限于本地桌面管道接口，若不支持远程急停按钮会自动置灰，需直接去 Codex 桌面窗口点停止。'
    ]},
    diff:{title:'工作树 Diff · 使用指南',intro:'直接读取指定本地 Git 仓库的改动统计与变更文件列表（包含未跟踪的新文件）。',bullets:[
      '顶部下拉框会自动汇总最近 Antigravity 对话、经纬任务及 Codex / Claude 会话涉及的本地工作区；选中后自动填入路径，再点击「读取 Diff」即可查看。',
      '也可以在输入框手填任意本地 Git 仓库绝对路径；读取成功后会自动加入近期列表。',
      '输出路径和内容会自动脱敏，且受大小上限保护防止刷爆面板。'
    ]},
    handoff:{title:'交接黑板（5 要素交接卡）· 使用指南',intro:'跨模型、跨软件无缝交接进度的共享便签，写进本地状态目录供所有宿主共享。',bullets:[
      '每张卡包含 5 要素：目标、决策与否决、锚点（关键文件/提交）、阻碍、下一步。',
      '点开「写一张交接卡」后，可在顶部下拉框选择最近的 Antigravity / Codex / Claude 对话，点击「✦ AI 生成草稿」将外发所选对话摘录，最多调用 1 次外部模型（不自动跨代理重试），核对修改后再点发布。',
      '发布后换到 Codex 桌面版、Claude Code 或 DSH 认领即可接力不丢上下文。'
    ]},
    weekly:{title:'每周复盘 · 使用指南',intro:'自动读取近 7 天通过编排器派发的运行账本，帮你量化多 Agent 协作效率。',bullets:[
      '统计运行次数、返工次数、阶段总耗时、各槽位命中率与长期闲置槽位。',
      '仅统计经由正式 MCP 工具派发的任务；初始状态为 0 属正常现象。'
    ]},
    health:{title:'工具健康 · 本地只读刷新',intro:'本地检查 Git、Codex CLI、Claude CLI 和 DSH，不调用模型。Codex 桌面通道 B 仅支持 Windows，默认不探测。',bullets:[
      '结果缓存 15 秒，点「刷新看板」只读刷新。连通测试另行外发固定词 WARP-OK，不发任务正文；按钮显示含档位复测的调用上限。'
    ]}
  };

  const helpDialog=$('helpDialog');
  function openHelp(key){
    const item=HELP[key];if(!item)return;
    $('helpTitle').textContent=item.title;
    const ul=node('ul');for(const line of item.bullets)ul.append(node('li',line));
    $('helpBody').replaceChildren(node('p',item.intro),ul);
    if(typeof helpDialog.showModal==='function')helpDialog.showModal();
  }
  $('helpClose').onclick=()=>helpDialog.close();
  helpDialog.onclick=e=>{if(e.target===helpDialog)helpDialog.close()};
  for(const b of document.querySelectorAll('[data-help]'))b.onclick=()=>openHelp(b.dataset.help);

  const paletteBtns=[...document.querySelectorAll('#paletteSeg [data-palette]')];
  function applyPalette(v){
    if(v==='host')document.documentElement.removeAttribute('data-palette');
    else document.documentElement.setAttribute('data-palette',v);
    for(const b of paletteBtns)b.setAttribute('aria-checked',String(b.dataset.palette===v));
  }
  for(const b of paletteBtns)b.onclick=()=>applyPalette(b.dataset.palette);

  const confirmDialog=$('confirmDialog');
  function confirmChoice(title,text,discard,{allowSave=false}={}){
    if(confirmDialog.open||$('helpDialog').open||$('updateDialog').open)return Promise.resolve('cancel');
    if(typeof confirmDialog.showModal!=='function')return Promise.resolve(window.confirm(text)?'discard':'cancel');
    $('confirmTitle').textContent=title;
    $('confirmText').textContent=text;
    $('confirmDiscard').textContent=discard;
    $('confirmCancel').textContent=allowSave?'留在此页':'取消';
    $('confirmSave').hidden=!allowSave;
    return new Promise(resolve=>{
      const done=choice=>{confirmDialog.close();resolve(choice)};
      $('confirmSave').onclick=()=>done('save');
      $('confirmDiscard').onclick=()=>done('discard');
      $('confirmCancel').onclick=()=>done('cancel');
      confirmDialog.oncancel=e=>{e.preventDefault();done('cancel')};
      confirmDialog.showModal();
      $('confirmCancel').focus();
    });
  }

  const projectSelect=$('projectSelect');
  $('inheritSettings').onclick=async()=>{
    if(!repoPath||!flow||flow.isSaving()||switching)return;
    const choice=await confirmChoice('恢复继承全局','此项目的工作流、自主权及审查轮数覆盖和未保存改动将被清除。确定恢复继承全局？','恢复继承全局');
    if(choice==='discard'){
      await flow.restoreInheritance();
      if(!$('inheritSettings').hidden)$('inheritSettings').focus();
    }
  };
  document.addEventListener('keydown',e=>{
    const shortcut=consoleShortcut(e,flow?.isDirty());
    const dialogOpen=$('releaseDialog').open||confirmDialog.open||$('helpDialog').open||$('updateDialog').open||launch.isOpen()||!!flow?.isFallbackReminderOpen?.()||!!document.getElementById('modelDiagDialog')?.open;
    if(shortcut==='project'&&!projectSelect.disabled&&!dialogOpen){
      e.preventDefault();closeActiveModelPicker();projectSelect.focus();
    }else if(shortcut==='save'){
      e.preventDefault();
      if(!switching&&!dialogOpen)void flow.save();
    }else if(shortcut==='close'&&!dialogOpen&&closeActiveModelPicker(null,true)){
      e.preventDefault();
    }
  });
  function paintProjectScope(){
    const project=projects.find(p=>p.repoPath===repoPath);
    const title=repoPath?'当前编辑：'+(project?.label??repoPath)+' 的覆盖设置（未覆盖项继承全局）':'全局设置';
    $('settingsScope').textContent=title;
    $('inheritSettings').hidden=!repoPath;
  }
  async function listProjects(){
    if(!can('project_list'))return false;
    const result=await api('project_list');
    projects=result.projects;
    const options=projects.map(p=>{
      const option=new Option(p.label+'（'+p.activeRuns+' 个活跃运行）',p.repoPath);
      option.title=p.repoPath;
      return option;
    });
    if(repoPath&&!projects.some(p=>p.repoPath===repoPath))options.push(new Option(repoPath+'（不在项目列表）',repoPath));
    projectSelect.replaceChildren(new Option('全局（不选项目）',''),...options);
    projectSelect.value=repoPath;
    paintProjectScope();
    return true;
  }
  function lockProjectPanels(locked){
    projectSelect.disabled=locked||!can('project_list');
    $('flow').inert=locked;
    $('board').inert=locked;
  }
  projectSelect.onchange=async()=>{
    const next=projectSelect.value;
    projectSelect.value=repoPath;
    if(next===repoPath||switching||flow?.isSaving()||isModelPickerSaving())return;
    switching=true;
    lockProjectPanels(true);
    try{
      if(flow?.isDirty()&&await confirmChoice('放弃未保存改动？','切换项目会放弃当前设置的未保存改动。','放弃改动并切换')!=='discard')return;
      if(await refreshBoard(next))rememberProject(repoPath);
    }finally{switching=false;lockProjectPanels(false);projectSelect.focus();if(autoVersionCheck)release.ready(can('release_check'),true)}
    void pollLiveOnce();
  };

  const reports=mountReports({web,api,$,node,button,message,can});
  const notices=mountNotices({api,can,$,node,button,message,getProject:()=>repoPath});
  mountModelDiagnostics({api,can,message});
  // 默认会话只取后端在宿主提供时返回的 controllerConversationId；每次读取状态都覆盖，切项目时清空。
  // 活跃运行或协同建议的会话只在确认属于当前项目时作为显式候选，由用户在弹窗中点选，绝不自动采用。
  let controllerConversationId='',controllerCandidate='';
  const syncController=s=>{controllerCandidate=s?.controllerCandidate||'';const v=s?.controllerConversationId;controllerConversationId=typeof v==='string'?v.trim():''};
  const conversationCandidates=()=>{
    const out=[],want=normalizeProjectPath(repoPath);
    const add=(id,repo,label)=>{
      if(typeof id!=='string'||!id.trim()||id.trim()==='default'||!want||normalizeProjectPath(repo)!==want)return;
      if(!out.some(c=>c.id===id.trim()))out.push({id:id.trim(),label});
    };
    add(controllerCandidate,repoPath,'本机指定的主控候选，需核对会话');
    if(lastLiveRun&&['running','blocked'].includes(lastLiveRun.status))add(lastLiveRun.conversationId,lastLiveRun.repoPath,'本项目最近登记的运行');
    add(lastAdvice?.conversationId,lastAdvice?.repoPath,'本项目最近的协同建议');
    return out;
  };
  const launch=mountLaunch({api,can,message,
    getContext:()=>({connected,repoPath,projectLabel:projects.find(p=>p.repoPath===repoPath)?.label??'',
      conversationId:controllerConversationId,conversationCandidates:conversationCandidates(),
      goal:$('goal').value,draftDirty:Boolean(flow?.isDirty())}),
    onStarted:()=>{void pollLiveOnce()},
  });
  $('launchRun').onclick=()=>{
    if(switching||flow?.isSaving())return;
    if(flow?.maybeRemindFallbacks?.('long_run',{onContinue:()=>launch.open()}))return;
    launch.open();
  };
  let flow,active='flow';
  const agentStatus=mountAgentStatus({$,node,button,can,api,message,confirmChoice,
    ready:()=>workflowLoaded&&!switching&&!flow?.isSaving(),
    probe:id=>{const model=flow?.getProbeOptions()?.models?.[id];return runSharedProbe([id],{models:id!=='gemini'&&model?{[id]:model}:{}})}
  });
  const dirty=()=>!!(flow?.isDirty()||flow?.hasLexDraft()||flow?.isSaving()||promptDirty||isModelPickerSaving()||
    document.querySelector('.mp-search, #flow :invalid')||Object.keys(keys).some(k=>$('field-'+k)?.value?.trim()));
  const monitor=mountMonitor({$,node,button,api,can,visible:()=>active==='board'&&!switching,
    project:()=>repoPath,openRun:id=>reports.openRun(id),
    openReview:id=>{void reviewPanel.history(id);$('reviewPanel').scrollIntoView({block:'center'})},
    openBudget:()=>{switchTab('usage');reports.openBudget(repoPath)}
  });
  const reviewPanel=mountQuickReview({confirmChoice,changed:()=>void monitor.refresh(true),api,$,node,button,project:()=>repoPath,
    busy:()=>switching||flow?.isDirty()||flow?.isSaving()});
  async function reloadSettings(until){
    const version=flow.getSettingsVersion(),project=projectVersion,board=boardVersion;
    const hold=()=>dirty()||switching||document.querySelector('dialog[open]')||document.activeElement?.matches('input,textarea,select,[contenteditable=true]');
    const held=hold();
    const s=await api('release_snapshot',repoPath?{repoPath}:{});
    if(Date.now()>=until||project!==projectVersion||board!==boardVersion||version!==flow.getSettingsVersion())return 'error';
    if(held||hold())return 'held';
    flow.setSettings(s,Boolean(repoPath),false);
    flow.setCatalog(s.modelCatalog);lastCatalog=s.modelCatalog;
    return s.modelCatalog.gemini?.directory==='live'?'loaded':'cached';
  }
  let autoVersionCheck=false,workflowLoaded=false,nativeHandoff=false;
  const release=mountRelease({$,node,api,dirty:()=>dirty()||(nativeHandoff&&guard()==='draft'),reloadSettings,can,
    panelGuard:()=>nativeHandoff?{panelReady:workflowLoaded&&!document.hidden,panelDirty:!!guard()||!!probeInFlight}:{},
    probePlan:()=>probeInFlight?null:flow?.getProbeOptions(),
    fullProbe:plan=>runSharedProbe(plan.agents,plan),
    upgrade:web?(view,ready)=>transport.upgrade?.(view,()=>ready()&&!guard()&&!document.hidden):null,
    context:()=>autoVersionCheck?{panelReady:!!(connected&&initialized&&workflowLoaded&&flow&&!switching),...(repoPath?{repoPath}:{})}:{}});
  let initialized=false;
  function guard(){
    if(!initialized)return 'busy';
    if(!connected||!flow||!can('release_check'))return 'offline';
    if(switching||flow.isSaving()||isModelPickerSaving())return 'busy';
    if(dirty()||Object.keys(keys).some(k=>$('field-'+k)?.value)||$('goal').value!==$('goal').defaultValue||$('slot').value||$('worktree').value)return 'draft';
    if(document.querySelector('dialog[open]')||(document.hasFocus()&&document.activeElement?.matches('input,select,textarea,[contenteditable=true]')))return 'editing';
    if(lastActiveJobs.length||['running','blocked'].includes(lastLiveRun?.status))return 'tasks';
    return null;
  }
  if(web)mountActivation({view:release.view,inspect:release.inspect,guard});
  transport.registerView?.(release.view);
  function switchTab(target){
    closeActiveModelPicker();
    active=target;
    for(const x of document.querySelectorAll('[data-tab]')){
      const on=x.dataset.tab===target;$(x.dataset.tab).hidden=!on;x.setAttribute('aria-selected',String(on));
    }
    if(active==='board'&&connected)refreshBoard();
    if(active==='usage'&&connected)reports.usage();
  }
  const update=mountUpdate({$,api,can,message,HELP,openTab:switchTab,isBusyModal:()=>Boolean(document.querySelector('dialog[open]'))});
  for(const b of document.querySelectorAll('[data-tab]'))b.onclick=async()=>{
    const next=b.dataset.tab;if(next===active||switching||flow?.isSaving())return;
    if(active==='flow'&&flow?.isDirty?.()){
      const choice=await confirmChoice('工作流还没保存','你调整了阵型、模型或节点配置，这些改动还没有写入本地配置文件。要现在保存吗？','暂不保存',{allowSave:true});
      if(choice==='cancel')return;
      if(choice==='save'&&!(await flow.save()))return;
    }
    switchTab(next);
  };

  const dry=()=>flow?.preview();
  for(const w of workers)$('agent').add(new Option(w,w));$('agent').value='codex';
  const selector=()=>({agent:$('agent').value,...($('slot').value.trim()?{slot:$('slot').value.trim()}:{})});
  function count(){const t=$('text').value,n=t?t.split(/\r?\n/).length:0;$('count').textContent=`${n} 行 · ${Array.from(t).length} 字符`+(n>30?' · 已超过 30 行，建议精简关键指令':'');$('count').classList.toggle('warn',n>30)}
  let contextVersion=0, editing=0,promptDirty=false;
  const compiled=latest(async current=>{const v=contextVersion;const r=await api('prompt_preview',{...selector(),mode:$('mode').value,templateText:$('text').value});if(current()&&v===contextVersion)$('compiled').textContent=r.prompt},s=>$('compiled').textContent=s);
  const loadEditor=latest(async current=>{const version=editing;const r=await api('prompt_preview',selector());if(!current()||version!==editing)return;$('text').value=r.templateText||'';$('mode').value=r.mode||'append';count();$('compiled').textContent=r.prompt},s=>$('compiled').textContent=s);
  function changedSelector(){promptDirty=false;contextVersion++;editing++;$('text').value='';$('compiled').textContent='载入模板…';count();loadEditor()}
  $('agent').onchange=changedSelector;$('slot').oninput=changedSelector;function edit(){promptDirty=true;editing++;count();compiled()}$('text').oninput=edit;$('mode').onchange=edit;
  for(const k of ['goal','scope','forbidden','rejected','acceptance','context']){const chip='{{'+k+'}}';$('chips').append(button(chip,()=>{const t=$('text');t.setRangeText(chip,t.selectionStart,t.selectionEnd,'end');t.focus();edit()}))}
  action('savePrompt',async()=>{const r=await api('prompt_save',{...selector(),mode:$('mode').value,templateText:$('text').value});promptDirty=false;message(r.warnings.length?'已保存；模板较长，建议精简':'模板已保存');dry()});
  action('reset',async()=>{await api('prompt_reset',selector());changedSelector();dry();message('已移除当前自定义模板')});
  function definitions(pairs){const dl=node('dl');for(const [k,v] of pairs){dl.append(node('dt',k),node('dd',Array.isArray(v)?v.join('\n')||'无':String(v??'—')))}return dl}
  for(const [k,title] of Object.entries(keys)){const t=node('textarea');t.id='field-'+k;t.rows=2;$('cardFields').append(label(title,t))}
  action('publish',async()=>{const card={};for(const k in keys){const v=$('field-'+k).value.trim();card[k]=['goal','next_action'].includes(k)?v:lines(v)}if(!card.goal||!card.next_action)throw Error('请填写目标与下一步');await api('handoff_publish',{actor,card});for(const k in keys)$('field-'+k).value='';$('aiDraftMeta').textContent='';await refreshBoard();$('composeCard').open=false;message('交接卡已发布')});
  function paintBoard(s){
    const states={ready_for_handoff:['待认领','run'],claimed:['已认领','muted'],completed:['已完成','ok']};
    const cards=s.handoffCards.map(c=>{const e=node('article');e.className='hcard';const top=node('div');top.className='hcard-head';
      const [text,tone]=states[c.status]??[c.status,'muted'];const pill=node('span',text);pill.className='pill '+tone;top.append(pill);
      e.append(top,definitions(Object.entries(keys).map(([k,title])=>[title,c[k]])));
      const claim=c.status==='ready_for_handoff';if(claim||(c.status==='claimed'&&c.recent_activity?.actor===actor)){const b=button(claim?'认领':'标记完成',async()=>{b.disabled=true;try{const action=claim?'handoff_claim':'handoff_complete';await request('app_console_action',{action,...handoffCardArgs(action,c,actor,repoPath)});await refreshBoard()}catch(err){message(err.message,true);b.disabled=false}});if(claim)b.className='primary';top.append(b)}return e});
    $('cards').replaceChildren(...(cards.length?cards:[emptyState('黑板还是空的','需要换宿主或换模型接力时，写一张交接卡留给下一位。')]));
    const w=s.weeklyReview,tiles=node('div');tiles.className='metrics compact';
    for(const [k,v] of [['运行次数',String(w.runs??0)],['返工次数',String(w.reworkCount??0)],['阶段耗时',fmtDuration(w.durationMs)]]){const d=node('div');d.append(node('small',k),node('strong',v));tiles.append(d)}
    const extra=[];
    if(w.guardStats){
      const g=w.guardStats,gm=node('div');gm.className='guard-metrics';
      for(const [k,v] of [['直改',g.directCount??0],['过审',g.reviewedCount??0],['豁免',g.waivedCount??0],['无审查记录',g.unregisteredCount==null?'未检查':g.unregisteredCount]]){const d=node('div');d.append(node('small',k),node('strong',String(v)));gm.append(d)}
      extra.push(gm);
    }
    const adoptText=w.guardStats?.collabSuggested?`采纳 ${w.guardStats.collabAccepted??0}/${w.guardStats.collabSuggested}（跳过 ${w.guardStats.collabDismissed??0}）`:'暂无建议记录';
    $('weekly').replaceChildren(tiles,...extra,definitions([['协同建议',adoptText],['槽位命中率',Object.entries(w.stageHitRate).map(([k,v])=>k+' '+Math.round(v*100)+'%')],['未使用槽位',w.unusedSlots]]));
    const h=s.health,av=s.agentAvailability?.agents??{};
    const runtime=s.runtime??h.runtime??{},hide=$('hideLocalPaths');
    const paintRuntime=()=>{
      const info=definitions([['版本',runtime.version],['发布通道',runtime.channel],['安装模式',runtime.installMode],['构建标识',runtime.buildId]]);
      for(const [title,path] of [['安装目录',runtime.appRoot],['配置目录',runtime.configDir],['数据目录',runtime.stateHome]]){
        const value=node('dd',!path?'—':hide.checked?'已隐藏':path);
        if(path&&!hide.checked)value.append(button('复制'+title,()=>copyTextWithFallback(path,{api,message,title:'复制'+title,okText:title+'已复制'})));
        info.append(node('dt',title),value);
      }
      $('runtimeInfo').replaceChildren(info);
    };
    hide.onchange=paintRuntime;paintRuntime();
    const chipInfo=(name,ok,probe)=>{
      const e=node('span');
      const isOk=probe?probe.status==='ok':Boolean(ok);
      const labelText=probe?(probe.status==='ok'&&Number.isFinite(probe.latencyMs)?`已连通 ${fmtDuration(probe.latencyMs)}`:probe.label):(ok?'可用':'未就绪');
      e.className='health-chip'+(isOk?' ok':probe?.status==='fail'?' bad':'');
      if(probe?.reason)e.title=probe.reason;
      e.append(node('i'),document.createTextNode(name),node('small',labelText));
      return e;
    };
    $('health').replaceChildren(
      chipInfo('Git',h.git?.available,null),
      chipInfo('Codex CLI',h.codex?.available&&h.codex?.appServerAvailable,av.codex),
      chipInfo('Codex Desktop',h.desktop?.historyConnected||h.desktop?.ipcConnected,h.desktop?.disabled?{label:'未启用探测'}:null),
      chipInfo('Claude CLI',h.claude?.available,av.claude),
      chipInfo('DSH',h.dsh?.headlessAvailable,av.dsh),
      chipInfo('Antigravity 模型',false,av.gemini),
    );
  }
  let dismissedDrift=null;
  function paintDrift(drift){
    const banner=$('driftBanner');
    const signature=(drift?.currentHead||'')+'|'+(drift?.changedFiles||[]).join(',');
    banner.hidden=drift?.drifted!==true||signature===dismissedDrift;
    if(banner.hidden){banner.replaceChildren();return}
    const warning=node('span',drift.message);
    if(drift.headChanged)warning.append(' ',node('code',drift.startedHead.slice(0,7)+' → '+drift.currentHead.slice(0,7)));
    banner.replaceChildren(warning,button('重新检查',async()=>{
      try{paintDrift(await api('runtime_version_status'))}catch(e){message(e.message,true)}
    }),button('暂不提示',()=>{dismissedDrift=signature;paintDrift(drift)}));
  }
  function paintJobs(rows){
    $('appHeader').dataset.running=String(rows.length>0);
    $('hdRunCount').hidden=!rows.length;$('hdRunCount').textContent=String(rows.length);
    if(!rows.length){$('jobs').replaceChildren(emptyState('暂无运行中的任务','外部 AI 在后台干活时，会实时出现在这里。'));return}
    const list=node('div');list.className='job-list';
    const agentNames={host:'主控',codex:'Codex',claude:'Claude',dsh:'DSH',gemini:'Antigravity',codex_desktop:'Codex Desktop'};
    list.append(...rows.toSorted((a,b)=>(b.kind==='master')-(a.kind==='master')).map(job=>{
      const row=node('div');row.className='job-row';row.dataset.jobId=job.jobId||'';row.dataset.agent=job.agent||'';
      const main=node('div');main.className='job-main';
      const top=node('div');top.className='job-head';
      const title=node('strong',job.title||'后台任务');title.className='job-title';title.title=job.title||'后台任务';
      if(job.kind==='master'){row.classList.add('is-master');const badge=node('span','主控');badge.className='badge';top.append(badge)}
      top.append(title,statusPill(job.status));
      const parts=[agentNames[job.agent]??job.agent];
      if(job.claudeMode==='background')parts.push(({starting:'正在切换到终端会话',permission:'终端等待授权',running:'终端会话运行中'})[job.sessionState]||'终端会话');
      if(job.projectKnown===false)parts.push('项目归属未知');
      if(job.model)parts.push(job.model);
      if(job.slot&&job.slot!==job.agent)parts.push('槽位 '+job.slot);
      if(Number.isFinite(job.startedAt))parts.push('已运行 '+fmtDuration(Math.max(0,Date.now()-job.startedAt)));
      const meta=node('div');meta.className='job-meta';
      const shortId=String(job.jobId??'');
      const id=node('code','#'+(shortId.length>12?shortId.slice(0,8):shortId));id.className='job-id';id.title='任务编号：'+shortId;
      meta.append(node('span',parts.join(' · ')),id);
      main.append(top,meta);
      const stop=button('一键急停',async()=>{
        stop.disabled=true;
        try{const {agent,scope,jobId}=job;const result=await api('cancel_job',{agent,scope,jobId});
          message(result.supported===false||result.requested===false?'未发出中断请求':'已请求中断，请刷新核对状态');await refreshBoard();
        }catch(e){message(e.message,true);stop.disabled=false}
      });stop.className='danger';stop.disabled=web||!can('cancel_job')||job.canCancel!==true;
      if(stop.disabled)stop.title=job.cancelHint||(web?'独立 Web 控制台仅只读查看，急停请在宿主 MCP 工作台操作':'当前任务不支持精确中断');
      const actions=node('div');actions.className='job-actions';actions.append(stop);
      row.append(main,actions);return row;
    }));
    $('jobs').replaceChildren(list);
  }
  function paintWorktrees(items=[]){
    const sel=$('worktreePicker'),current=$('worktree').value.trim();
    const placeholder=new Option(items.length?'— 选择最近工作区，或在下方手动输入 —':'— 暂未发现近期工作区，请手动输入路径 —','');
    const opts=[placeholder,...items.map(it=>{
      const suffix=`（${it.sourceLabel}${it.isGit?' · Git':' · 非 Git'}）`;
      return new Option(`${it.name} · ${it.path}${suffix}`,it.path);
    })];
    sel.replaceChildren(...opts);
    if(current&&items.some(it=>it.path===current))sel.value=current;
  }
  $('worktreePicker').onchange=()=>{const v=$('worktreePicker').value;if(v)$('worktree').value=v};

  let convMap=new Map(),convsLoaded=false;
  const sourceBadge={agy:'Antigravity',codex:'Codex',claude:'Claude'};
  async function loadConversations(force=false){
    if(convsLoaded&&!force)return;
    const sel=$('convPicker'),prev=sel.value;
    sel.replaceChildren(new Option('正在读取最近对话…',''));
    try{
      const {items=[]}=await api('recent_conversations',{limit:20});
      convMap=new Map(items.map(it=>[it.key,it]));
      const opts=[new Option(items.length?'— 请选择最近的对话 —':'— 暂未找到近期本地对话记录 —',''),
        ...items.map(it=>{
          const ws=it.workspace?` · ${it.workspace}`:'';
          const tm=it.updatedAt?` · ${fmtTime(it.updatedAt)}`:'';
          return new Option(`[${sourceBadge[it.source]??it.source}] ${it.title}${ws}${tm}`,it.key);
        })];
      sel.replaceChildren(...opts);
      if(prev&&convMap.has(prev))sel.value=prev;
      else if(items.length)sel.value=items[0].key;
      convsLoaded=true;
    }catch(e){
      sel.replaceChildren(new Option('读取最近对话失败，请点击右侧重试',''));
      message(e.message,true);
    }
  }
  $('composeCard').ontoggle=()=>{if($('composeCard').open&&connected)loadConversations(false)};
  action('refreshConvs',()=>loadConversations(true));
  action('aiDraft',async()=>{
    const key=$('convPicker').value,picked=convMap.get(key);
    if(!picked)throw Error('请先在下拉框中选择一个最近的对话');
    const meta=$('aiDraftMeta');meta.classList.remove('warn');
    meta.textContent='正在发送所选对话摘录，最多调用 1 次外部模型（不自动跨代理重试）…';
    try{
      const {card,meta:info}=await api('handoff_ai_draft',{source:picked.source,id:picked.id});
      for(const k in keys){
        const val=card[k];
        $('field-'+k).value=Array.isArray(val)?val.join('\n'):String(val??'');
      }
      $('cardFields').classList.add('draft-filled');
      setTimeout(()=>$('cardFields').classList.remove('draft-filled'),2600);
      const modelTag=info.generatorModel?`（${info.generatorModel}）`:'';
      meta.textContent=`已由 ${info.targetAgent}${modelTag} 生成草稿 · 摘录 ${info.excerptChars} 字符 · 最多 ${info.maxCalls} 次，耗时 ${fmtDuration(info.durationMs)} · 请核对修改后点击「发布交接卡」`;
      message('已填入 AI 交接卡草稿，请核对后再发布');
    }catch(e){
      meta.classList.add('warn');meta.textContent='生成失败：'+e.message;throw e;
    }
  });

  let lastCatalog=null,lastAvailability=null,lastAdvice=null,collabDraft=null;
  function paintCollabBar(advice,catalog,availability){
    lastAdvice=advice;
    if(catalog)lastCatalog=catalog;
    if(availability!==undefined)lastAvailability=availability;
    const bar=$('collabBar');
    closeActiveModelPicker(bar);
    if(!advice||advice.recommend==='none'){collabDraft=null;bar.hidden=true;bar.replaceChildren();return}
    bar.hidden=false;
    const convId=advice.conversationId??'default',taskHash=advice.taskHash;
    if(advice.dismissed){
      collabDraft=null;
      bar.className='collab-bar muted-bar';
      const info=node('div');info.className='collab-info';
      info.append(node('strong','经纬协同 · 本任务已暂不提示'));
      const restore=button('恢复提示',async()=>{
        restore.disabled=true;
        try{await api('collab_restore',{conversationId:convId,taskHash});const fresh=await api('collab_advice_latest',{conversationId:convId});paintCollabBar(fresh,lastCatalog,lastAvailability);message('已恢复本任务协同建议')}
        catch(e){message(e.message,true);restore.disabled=false}
      });
      bar.replaceChildren(info,restore);return;
    }
    bar.className='collab-bar';
    const info=node('div');info.className='collab-info';
    const avoidNote=advice.avoidedSameBrand?' · 已避开同品牌宿主':'';
    const ctrls=node('div');ctrls.className='collab-ctrls';
    const cat=lastCatalog??{},av=lastAvailability?.agents??{};
    const agSel=node('select');agSel.title='仅本次临时切换代理';
    const selectableAgents=[];
    for(const [k,v] of Object.entries(cat))if(k!=='host'){
      const st=av[k],glyph=st?.glyph??'○',failed=st?.status==='fail';
      const opt=new Option(`${glyph} ${v.label}${failed?' · 未连接':''}`,k);
      if(failed)opt.disabled=true;else selectableAgents.push(k);
      agSel.add(opt);
    }
    if(advice.agent&&![...agSel.options].some(o=>o.value===advice.agent)){const o=new Option(advice.agent,advice.agent);if(av[advice.agent]?.status==='fail')o.disabled=true;else selectableAgents.push(advice.agent);agSel.add(o)}
    const draft=collabDraft?.conversationId===convId&&collabDraft?.taskHash===taskHash?collabDraft:null;
    const draftAgent=draft?.agent&&selectableAgents.includes(draft.agent)?draft.agent:null;
    const switched=Boolean(advice.agent&&selectableAgents.length&&!selectableAgents.includes(advice.agent));
    const initialAgent=draftAgent??(selectableAgents.includes(advice.agent)?advice.agent:(selectableAgents[0]??advice.agent??'claude'));
    const defaultMdlFor=ag=>cat[ag]?.entries?.find(e=>e.source==='builtin')?.id??cat[ag]?.models?.[0]??'';
    const initialModel=draftAgent?(draft.model??''):(initialAgent===advice.agent?(advice.model||defaultMdlFor(initialAgent)):defaultMdlFor(initialAgent));
    const initialLabel=cat[initialAgent]?.label??advice.agentLabel??initialAgent;
    const subText=!selectableAgents.length?'全部外部代理未连接，当前无法外派协同顾问':`推荐 ${initialLabel}（${initialModel}）· 预计调用 ${advice.expectedCalls??1} 次${avoidNote}${switched?' · 原推荐未连接已切备选':''}`;
    info.append(node('strong',`💡 经纬协同 · ${advice.reason}`),node('small',subText));
    agSel.value=initialAgent;
    let pickedModel=initialModel;
    const saveDraft=()=>{collabDraft={conversationId:convId,taskHash,agent:agSel.value,model:pickedModel}};
    const pickerHost=node('span');
    const mountCollabPicker=(agent,preferred)=>{
      closeActiveModelPicker(bar);
      pickedModel=preferred||defaultMdlFor(agent);
      const picker=createModelPicker({
        agent,
        agentInfo:cat[agent],
        value:pickedModel,
        size:'xs',
        message,
        onChange:v=>{pickedModel=v;saveDraft()},
      });
      pickerHost.replaceChildren(picker.el);
    };
    mountCollabPicker(initialAgent,initialModel);
    agSel.onchange=()=>{closeActiveModelPicker();mountCollabPicker(agSel.value,'');saveDraft()};
    const sendCmd=async(code,labelText)=>{
      const pickedAgent=agSel.value,mdl=pickedModel.trim();
      const cmd=`${code}（仅本次使用 ${pickedAgent}${mdl?' / '+mdl:''}）：${labelText}`;
      message(await transport.sendMessage(cmd,api) || `已发送 ${code} 指令`);
    };
    const b1=button('w1 审查',()=>sendCmd('w1','请独立挑刺审查当前方案').catch(e=>message(e.message,true)));
    const b2=button('w2 背靠背对比',()=>sendCmd('w2','请依据用户原话背靠背另写一版对比').catch(e=>message(e.message,true)));
    if(!selectableAgents.length){b1.disabled=true;b2.disabled=true;b1.title=b2.title='全部外部代理未连接，请先排查连通性'}
    if(advice.recommend==='co_propose')b2.className='primary';else b1.className='primary';
    const b0=button('w0 不再提示',async()=>{
      b0.disabled=true;
      try{await api('collab_dismiss',{conversationId:convId,taskHash});paintCollabBar({...advice,dismissed:true},lastCatalog,lastAvailability);message('本任务将不再主动提示')}
      catch(e){message(e.message,true);b0.disabled=false}
    });b0.className='ghost';
    ctrls.append(agSel,pickerHost,b1,b2,b0);
    bar.replaceChildren(info,ctrls);
  }

  function paintDiff(d){
    const disabled=!can('read_diff');
    $('readDiff').disabled=$('worktreePicker').disabled=disabled;
    if(disabled){$('diff').textContent='独立 Web 控制台暂不提供工作树 Diff，请在宿主 MCP 工作台查看';return}
    $('diff').textContent=d?.error??(d?[d.diffStat||'无已跟踪文件差异',...d.changedPaths,d.truncated?'（列表已截断）':''].join('\n'):'选择或输入仓库路径后点「读取 Diff」')}
  let lastActiveJobs=[];
  function paintMonitor(s,lexEpoch,projectChanged=false){
    lastActiveJobs=Array.isArray(s.activeJobs)?s.activeJobs:[];
    $('cleanZombiesBtn').hidden=!can('zombie_cleanup');
    autoVersionCheck=s.autoVersionCheck===true&&['antigravity','codex'].includes(s.hostInfo?.kind)&&!web;
    nativeHandoff=autoVersionCheck&&s.nativeHandoff===true;
    if(!autoVersionCheck||initialized&&!switching)release.ready(can('release_check'));
    paintDrift(s.runtimeDrift);update.setDrifted(Boolean(s.runtimeDrift?.drifted));paintBoard(s);paintJobs(lastActiveJobs);
    if(!Array.isArray(s.activeJobs))$('jobs').replaceChildren(emptyState('任务读取失败','请刷新后重试。'));
    reports.monitor({...s,repoPath},projectChanged);
    monitor.sync(s,projectChanged);
    agentStatus.sync(s,projectChanged);
    notices.sync(projectChanged);
    if(Array.isArray(s.recentWorktrees))paintWorktrees(s.recentWorktrees);
    if('latestAdvice' in s&&!isModelPickerSaving())paintCollabBar(s.latestAdvice,s.modelCatalog,s.agentAvailability);
    if(s.gitHookStatus&&flow?.setHookStatus)flow.setHookStatus(s.gitHookStatus);
    if(s.agentAvailability&&flow?.setAvailability)flow.setAvailability(s.agentAvailability);
    if(s.modelCatalog&&flow?.setCatalog)flow.setCatalog(s.modelCatalog);
    if(s.hostInfo&&flow?.setHostInfo)flow.setHostInfo(s.hostInfo);
    if(s.collabLexicon&&flow?.setLexicon)flow.setLexicon(s.collabLexicon,lexEpoch);
  }
  let boardVersion=0,diffVersion=0;
  async function refreshBoard(next=repoPath,{refreshSettings=false}={}){
    if(switching&&next===repoPath)return false;
    const v=++boardVersion,path=$('worktree').value.trim(),d=++diffVersion,lexEpoch=flow?.getLexEpoch?.();
    const settingsVersion=flow?.getSettingsVersion();
    try{
      const s=await stateRequest(path,next);
      if(v!==boardVersion)return false;
      capabilities=new Set(s.capabilities);
      const changed=next!==repoPath;
      reviewTrial=s.reviewTrial;
      if(reviewTrial)document.querySelector('.hd-sub').textContent=reviewTrial.demo?'经纬 · Merid · 演示项目，任务与独审均为模拟':'经纬 · Merid · 隔离配置，复测和审查可调用真实模型';
      $('quickReview').hidden=!can('quick_review');
      if(changed||!can('quick_review'))reviewPanel.reset();
      if(changed){
        repoPath=next;++projectVersion;++jobsVersion;
        launch.reset();
        controllerConversationId=controllerCandidate='';
        lastLiveRun=lastRunId=lastRunVer=lastRunStale=null;
        projectSelect.value=repoPath;
        paintProjectScope();
      }
      syncController(s);
      if(!flow)loadFlow(s);
      else if(changed)flow.setSettings(s,Boolean(repoPath));
      else if(refreshSettings&&!isModelPickerSaving())refreshCleanSettings(flow,s,Boolean(repoPath),settingsVersion);
      workflowLoaded=!!s.workflow;
      paintMonitor(s,lexEpoch,changed);
      if(d===diffVersion&&path===$('worktree').value.trim())paintDiff(s.diffPreview);
      return true;
    }catch(e){if(v===boardVersion){workflowLoaded=false;message(e.message,true)}return false}
  }
  let probeInFlight=null;
  async function runSharedProbe(agents,plan){
    if(plan&&probeInFlight)throw Error('已有测试正在运行');
    if(probeInFlight)return probeInFlight;
    const hBtn=$('probeHealthBtn');if(hBtn)hBtn.disabled=true;
    flow?.setProbing?.(true);agentStatus.setProbing(true);
    probeInFlight=(async()=>{
      try{
        // Explicit empty efforts suppress the optional second effort-diagnostic request.
        const options=plan?{models:plan.models,efforts:{codex:'',claude:'',dsh:''}}:
          agents?.length===1&&agents[0]==='gemini'?{}:flow?.getProbeOptions()??{};
        if(agents)options.agents=agents;
        if(options.agents?.length===0){message('没有可测试的 CLI，请先检查安装状态',true);return}
        const res=await api('connectivity_probe',options);
        if(res.modelCatalog){lastCatalog=res.modelCatalog;flow?.setCatalog?.(res.modelCatalog)}
        if(res.availability){lastAvailability=res.availability;flow?.setAvailability?.(res.availability);if(lastAdvice)paintCollabBar(lastAdvice,lastCatalog,lastAvailability)}
        await refreshBoard();
        const rows=Object.values(res.results??{});
        const passed=rows.filter(r=>r.ok||r.baseProbe?.ok).length;
        message(`连通测试 · 外发固定词，已请求 ${res.expectedCalls} 次，${passed} / ${rows.length} 个代理已连通`,passed<rows.length);
        return res;
      }catch(e){message(e.message,true);throw e}
      finally{probeInFlight=null;if(hBtn)hBtn.disabled=false;flow?.setProbing?.(false);agentStatus.setProbing(false)}
    })();
    return probeInFlight;
  }
  async function sendChatCmd(text){
    message(await transport.sendMessage(text,api) || '已发送指令到聊天框');
  }
  let runPollTimer=null,runPollBusy=-1,lastRunId=null,lastRunVer=null,lastRunStale=null,lastLiveRun=null;
  async function pollWorkflowRunOnce(){
    const version=projectVersion;
    if(!connected||document.hidden||runPollBusy===version)return;
    runPollBusy=version;
    try{
      const args={action:'workflow_run_poll'};
      if(lastRunId)args.sinceRunId=lastRunId;
      if(lastRunVer!=null)args.sinceVersion=lastRunVer;
      if(lastRunStale!=null)args.sinceStale=lastRunStale;
      const res=await poll(args);
      if(version!==projectVersion||!res)return;
      if(!res.changed)reports.retryRuns();
      if(res.activeRunId===null){
        if(lastLiveRun!==null){reports.refreshRuns();lastLiveRun=null;lastRunId=null;lastRunVer=null;lastRunStale=null;flow?.setLiveRun?.(null);}
      }else if(res.changed&&res.run){
        reports.refreshRuns();lastLiveRun=res.run;
        lastRunId=res.activeRunId;
        lastRunVer=res.version;
        lastRunStale=res.staleSig??'0:';
        flow?.setLiveRun?.(res.run);
      }else if(lastLiveRun&&['running','blocked'].includes(lastLiveRun.status)){
        flow?.tickLiveClock?.();
      }
    }catch{/* transient poll error ignored; next tick retries */}
    finally{if(runPollBusy===version)runPollBusy=-1;}
  }
  let jobsVersion=0,livePollBusy=false;
  async function refreshJobs(){
    if(!can('active_jobs_poll')||document.hidden)return;
    const version=++jobsVersion;
    const result=await poll({action:'active_jobs_poll'}).catch(()=>null);
    if(version!==jobsVersion)return;
    if(!Array.isArray(result?.jobs)){
      monitor.updateJobs(null);
      $('jobs').replaceChildren(emptyState('后台任务暂不可用','等待下次刷新。'));
      return;
    }
    lastActiveJobs=result.jobs;paintJobs(lastActiveJobs);monitor.updateJobs(lastActiveJobs);
  }
  async function pollLiveOnce(){
    if(!connected||document.hidden||livePollBusy)return;
    livePollBusy=true;
    notices.poll();
    void monitor.refresh();
    const scope=projectVersion;
    try{await Promise.all([refreshJobs().catch(()=>{if(scope===projectVersion)monitor.updateJobs(null)}),pollWorkflowRunOnce()])}
    finally{livePollBusy=false;scheduleRunPoll()}
  }
  function scheduleRunPoll(){
    clearTimeout(runPollTimer);
    if(!connected||document.hidden)return;
    runPollTimer=setTimeout(()=>{void pollLiveOnce()},2000);
  }
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden){clearTimeout(runPollTimer);runPollTimer=null;}
    else if(connected){void pollLiveOnce();}
  });
  function loadFlow(s){
    flow=mountWorkflow(s,{
      api,$,node,label,button,latest,message,scoped:Boolean(repoPath),
      reloadConflictedSettings:async(error,dirty)=>{
        if(dirty&&await confirmChoice('项目设置已冲突',error+'。刷新会放弃未保存的改动。','放弃改动并刷新')!=='discard')return;
        return stateRequest($('worktree').value.trim());
      },
      getRepoPath:()=>$('worktree').value.trim()||undefined,
      onEnsureFlowTab:()=>{if(active!=='flow')switchTab('flow')},
      runProbe:runSharedProbe,
      onFallbackSelection:release.selection,
      onCatalog:cat=>{lastCatalog=cat;if(lastAdvice)paintCollabBar(lastAdvice,lastCatalog,lastAvailability)},
      onSendCmd:text=>sendChatCmd(text).catch(e=>message(e.message,true)),
      onCancelJob:!can('cancel_job')?null:async({agent,jobId})=>{
        try{
          let match=lastActiveJobs.find(j=>j.jobId===jobId&&j.agent===agent);
          if(!match){
            const version=projectVersion,snap=await stateRequest('');
            if(version!==projectVersion)return;
            lastActiveJobs=Array.isArray(snap.activeJobs)?snap.activeJobs:[];
            match=lastActiveJobs.find(j=>j.jobId===jobId&&j.agent===agent);
          }
          if(!match?.scope)throw Error('该外部任务已不在运行中或无法核实作用域');
          await api('cancel_job',{agent,jobId,scope:match.scope});
          message('已发出急停指令');
          await refreshBoard();
          void pollWorkflowRunOnce();
        }catch(e){message(e.message,true)}
      },
    });
    if(lastLiveRun)flow.setLiveRun(lastLiveRun);
  }
  action('refresh',async()=>{await refreshBoard(repoPath,{refreshSettings:true});if($('composeCard').open)await loadConversations(true);await listProjects()});
  $('probeHealthBtn').onclick=()=>{runSharedProbe().catch(()=>{})};
  action('cleanZombiesBtn',async()=>{
    if(!can('zombie_cleanup'))return;
    const r=await api('zombie_cleanup',{dryRun:false});
    message(`已清理：僵尸锁 ${r.removedLocks.length} 个，工作进程记录 ${r.prunedWorkers.length} 条，活动记录 ${r.prunedActivities.length} 条`);
    await refreshJobs();
  });
  action('readDiff',async()=>{const d=++diffVersion,path=$('worktree').value.trim();try{const r=await api('read_diff',{worktreePath:path});if(d===diffVersion&&path===$('worktree').value.trim()){paintDiff(r);api('recent_worktrees',{}).then(w=>paintWorktrees(w.items)).catch(()=>{})}}catch(e){if(d===diffVersion)paintDiff({error:e.message})}});
  function applyContext(ctx){if(ctx?.theme)document.documentElement.dataset.theme=ctx.theme}
  function openTab(tab){const id={pipeline:'flow',prompts:'lab',monitor:'board',usage:'usage'}[tab];if(id&&id!==active)switchTab(id)}
  transport.onHostContextChanged(applyContext);
  transport.onToolInput(({arguments:args})=>{if(typeof args?.worktreePath==='string')$('worktree').value=args.worktreePath;openTab(args?.tab)});
  transport.onToolResult(r=>{const s=r.structuredContent;if(!s||r.isError){message(r.content?.[0]?.text??'无法打开面板',true);return}openTab(s.tab);if(!boardVersion){capabilities=new Set(s.capabilities);syncController(s);paintMonitor(s);paintDiff(s.diffPreview)}});
  action('ask',async()=>{if(transport.canSendMessage())await transport.sendMessage('请帮我分析经纬工作台中的监控状态。')});
  async function start(){
    if(web){paintDiff(null);paintJobs([])}
    await transport.connect();applyContext(transport.getHostContext());connected=true;
    const canMsg=transport.canSendMessage();
    $('ask').hidden=!canMsg;$('hdSep').hidden=!canMsg;
    lockProjectPanels(true);
    try{
      await refreshBoard();
      if(await listProjects()){
        const restored=reviewTrial?projects[0]?.repoPath:restoreProject(projects);
        if(restored&&!await refreshBoard(restored))workflowLoaded=false;
      }
    }catch(e){message(e.message,true)}
    finally{lockProjectPanels(false)}

    initialized=true;if(autoVersionCheck)release.ready(can('release_check'),true);update.ready();changedSelector();if(active==='usage')reports.usage();
    if(active==='flow'&&workflowLoaded)flow?.maybeRemindFallbacks?.('first_use');
    void pollLiveOnce();
  }
  return start().catch(e=>message(e.message,true));
}
