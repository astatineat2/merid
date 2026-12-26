// The host owns validation, prompt compilation and persistence. Edits stay local until Save.
import {createFallbackReminder} from './fallback-reminder.js';
import {copyTextWithFallback,emptyState,fmtDuration,fmtTime} from './ui.js';
import {projectSettingsPatch} from './project-ui.js';
import {isPickerOpen,createModelPicker,isAgyVariant,closeActiveModelPicker,isModelPickerSaving} from './model-picker.js';
import {STATUS_META,effectiveStatus,statusTag,paintRunBanner,paintStepInspector} from './run-ui.js';
import {EXTERNAL_AGENTS,extractWorkflowModels,probeCallLimit,DEFAULT_CLAUDE_EFFORTS,DEFAULT_DSH_EFFORTS} from '../../../core/effort.mjs';
export {probeCallLimit};

// Antigravity encodes the level/variant in --model. Never send a separate effort flag.
export function agyVariants(info,id){
  const family=info?.families?.find(f=>f.key!=='other'&&f.versions.some(v=>v.id===id));
  if(!family||!family.versions.some(v=>v.id===id&&isAgyVariant(v)))return [];
  const live=new Set(info.cliIds??[]);
  return family.versions.filter(v=>isAgyVariant(v)&&(!live.size||live.has(v.id)||v.id===id));
}
function bindVariant(select,info,id,change){
  const variants=agyVariants(info,id);
  if(!variants.length)return false;
  select.replaceChildren(...variants.map(v=>new Option(v.label,v.id)));
  select.value=id;
  select.disabled=variants.length<2;
  select.title=id;
  select.onchange=()=>change(select.value);
  return true;
}
export function resolveEffortOptions(agent,model,modelCatalog) {
  const info=modelCatalog?.[agent]??{};
  if(!EXTERNAL_AGENTS.includes(agent)||info.effortSupport==='none')
    return {supported:false,levels:[],defaultEffort:null,disabledLabel:'由型号决定'};
  if(agent==='dsh')return {supported:true,levels:DEFAULT_DSH_EFFORTS,defaultEffort:null};
  if(agent==='claude')return {supported:true,levels:info.efforts??DEFAULT_CLAUDE_EFFORTS,defaultEffort:info.defaultEffort??null};
  const matches=e=>e.id===model&&e.efforts?.length;
  const entry=info.entries?.find(matches)??info.families?.flatMap(f=>f.versions??[]).find(matches);
  return {supported:true,levels:entry?.efforts??['none','minimal','low','medium','high','xhigh'],defaultEffort:entry?.defaultEffort??null};
}
export const defaultEffortLabel=({defaultEffort})=>defaultEffort?`默认 (${defaultEffort})`:'默认';
export const nextEffort=(effort,{levels},agentChanged=false)=>!agentChanged&&levels.includes(effort)?effort:'';

// Browser mirror of the runtime cost ranks (failover-policy.mjs also loads Node APIs).
const modelRanks=new Map([
  [3,['gpt-6.2-astra','claude-opus','deepseek-v4.1-pro','gemini-4-pro','gemini-4-neon-high']],
  [2,['gpt-6.2-sol','claude-sonnet']],
  [1,['gpt-6.2-mini','claude-haiku','deepseek-v4.1-flash','gemini-4-neon-flash']],
].flatMap(([rank,ids])=>ids.map(id=>[id,rank])));
const getModelRank=id=>modelRanks.get(id?.toLowerCase().replaceAll(' ','-').replace(/^(claude-(?:opus|sonnet|haiku))(?:-\d+)+$/,'$1'));
const effortRank={'':2,none:0,minimal:0,low:1,medium:2,high:3,xhigh:4,max:5};
export function fallbackLockReason(primary,fb){
  if(fb.agent==='host')return '主控接管必须确认';
  if(fb.agent!==primary.agent)return '跨代理切换必须确认';
  const rank=getModelRank(fb.model),base=getModelRank(primary.model);
  if(rank==null||base==null)return '模型档位未知';
  if(rank>base)return '备用模型升档';
  if((effortRank[fb.effort??'']??99)>(effortRank[primary.effort??'']??2))return '备用思考程度升档';
  return '';
}

export function resetBuilderOverrides(backend,from,to){
  if(from!==to)Object.assign(backend,{overrideModel:'',overrideEffort:''});
}

export function draftProbeOptions(w){
  const {models,efforts}=extractWorkflowModels(w,(_,id)=>id?.trim()&&id.trim()!=='auto',{builderFirst:true});
  // Explicit defaults also clear saved choices when a draft removes the last lane for an agent.
  for(const agent of EXTERNAL_AGENTS){models[agent]??='auto';efforts[agent]??=''}
  return {models,efforts};
}

export function mountWorkflow(state,{api,$,node,label,button,latest,message,getRepoPath,runProbe,onCatalog,onFallbackSelection,onSendCmd,onCancelJob,reloadConflictedSettings,onEnsureFlowTab,scoped=false}) {
  let w=structuredClone(state.workflow),projectOverride=state.projectOverride??{},settingsVersion=0,saving=false;
  const can=action=>state.capabilities?.includes(action);
  let trustLevel=state.pipeline.trustLevel,rounds=state.pipeline.maxReviewRounds,editing,hookInfo=state.gitHookStatus??{status:'not_installed'};
  let availability=state.agentAvailability??null,probing=false,deferredBgRefresh=false;
  let liveRun=null,designOverride=false,inspectingNodeId=null;
  let catalog=state.modelCatalog;const presets=state.workflowPresets;
  const defaultBuiltins=['架构','选型','跨模块','重构','迁移','权限','architecture','migration','refactor'];
  let lexicon=state.collabLexicon??{version:1,pinned:['不可逆','安全边界'],builtins:defaultBuiltins,muted:[],learned:[]},lexOpen=false,lexEpoch=0,lexInFlight=0,lexQueue=Promise.resolve(),lexPaintTags=null;
  const lexDrafts={muted:'',learned:''},pendingLexKeys=new Set();
  const collabLevels=[
    {level:0,name:'从不',desc:'不主动建议协同',mult:null},
    {level:1,name:'低',desc:'仅高危/不可逆/拍板/连续返工',mult:2},
    {level:2,name:'中',desc:'架构/选型/重构类讨论时提醒（默认）',mult:1},
    {level:3,name:'高',desc:'扩展到中长设计讨论与明确返工',mult:0.5},
    {level:4,name:'特高',desc:'简短的设计/接口/实现讨论也提醒',mult:0.25},
    {level:5,name:'总是',desc:'非白名单请求每轮提醒（无冷却）',mult:0},
  ];
  const defaultHostTiers=[
    {id:'auto',label:'跟随主控默认（auto）',effective:'跟随主控',mapped:false},
    {id:'inherit',label:'继承主控模型（inherit）',effective:'inherit',mapped:false},
    {id:'pro',label:'高能力档（pro）',effective:'pro',mapped:false},
    {id:'flash',label:'均衡快速档（flash）',effective:'flash',mapped:false},
    {id:'flash_lite',label:'极速轻量档（flash_lite）',effective:'flash_lite',mapped:false},
  ];
  let hostInfo=state.hostInfo??{kind:'generic',label:'当前宿主',rawName:null,tiers:defaultHostTiers};
  const hostLabelFor=id=>{
    const name=hostInfo?.label||'当前宿主';
    return {
      master:`${name}（当前宿主 · 推荐）`,
      advisor1:`${name}（主控兼任 · 子代理档位）`,
      advisor2:`${name}（主控兼任 · 子代理档位）`,
      builder:`${name}（主控自己写 · 子代理档位）`,
      review:`${name}（主控自检 · 子代理档位）`,
    }[id]??`${name}（当前宿主）`;
  };
  const extNames={claude:'Claude',codex:'Codex 代理',dsh:'DSH',gemini:'Antigravity'};
  const params=()=>({workflow:w,trustLevel,maxReviewRounds:rounds});
  const snapshot=()=>JSON.stringify(params());
  let savedSnapshot=snapshot();
  const isDirty=()=>snapshot()!==savedSnapshot;
  function syncDirty(){const badge=$('dirtyBadge');if(badge)badge.hidden=!isDirty()}
  const modes=[['off','关闭'],['parallel','协同顾问（并行出方案）'],['audit','监督顾问（方案监督审查）']];
  const presetNames={daily:'日常开发',dual:'标准开发',triple_parallel:'双协同顾问（三方案并行）',supervised_full:'完整研发 · 监督顾问'};
  const presetBlurbs={daily:'主控单出方案，直接派活 · 最快最省',dual:'主控与协同顾问各自盲写，对比合成后再拍板',triple_parallel:'三路独立方案并行 · 适合重大架构探索',supervised_full:'合成方案后，监督顾问在拍板前查漏补缺'};
  const phaseNames={intake:'需求接入',propose:'独立提案',synthesize:'对比合成',supervise:'监督与修订',human_gate:'拍板',design_review:'设计互审',build_dispatch:'派活与独立核验',delivery:'交付横轨'};
  const preview=latest(async current=>{
    const plan=await api('workflow_dry_run',{...params(),goal:$('goal').value});
    if(!current())return;
    $('warnings').replaceChildren(...plan.warnings.map(text=>node('p',text)));
    const steps=plan.phases.flatMap(p=>p.operations),stops=steps.filter(s=>s.pause);
    $('pauseHint').textContent=`当前 ${plan.trustLevel}：`+(stops.length?`将在${stops.map(s=>'「'+s.title+'」').join('、')}${stops.length} 处停下问你`:'无暂停节点');
    const tile=(k,v)=>{const d=node('div');d.append(node('small',k),node('strong',v));return d};
    const metrics=node('div');metrics.className='metrics';
    metrics.append(tile('外部模型调用',`${steps.filter(s=>s.callsModel).length} 次`),tile('需要你拍板 / 确认',`${stops.length} 次`),tile('本次彩排花费','¥0'));
    const find=id=>plan.phases.findIndex(p=>p.id===id),advisors=plan.phases[find('propose')].advisors;
    const audit=find('supervise'),gate=find('human_gate'),gates=plan.phases[find('delivery')].steps.filter(s=>['merge','release'].includes(s.id));
    const checks=node('ul');checks.className='checks';
    const summary=plan.proposalSummary;
    const participation=summary&&advisors.length?'独立提案 '+summary.independent+' / '+summary.planned+'，主控兼任 '+summary.delegatedToHost+'，弃权 '+summary.abstained+(summary.quorumMet?'，达到共识人数':'，未达到共识人数'):'当前未启用独立提案顾问';
    for(const [ok,desc] of [[!advisors.length||summary?.quorumMet,participation],[audit<0||gate>audit,audit<0?'当前未启用监督顾问':gate>audit?'监督顾问排在拍板之前':'监督之后没有拍板节点'],[gates.every(s=>s.askFirst),!gates.length?'未启用合并或发布':gates.every(s=>s.askFirst)?'合并与发布前会先问你':'合并或发布将自动放行']]){const li=node('li',desc);if(!ok)li.className='warn';checks.append(li)}
    const details=node('details');details.append(node('summary','查看发给模型的完整提示词与原始数据'));
    for(const a of [...advisors,...(audit>=0?[plan.phases[audit]]:[])])details.append(node('h4',a.model),node('pre',a.prompt));
    details.append(node('h4','原始数据'),node('pre',JSON.stringify(plan,null,2)));
    const timeline=node('div');timeline.className='phases';
    plan.phases.forEach((p,i)=>{const card=node('article');card.className='phase';const ix=node('span',String(i+1));ix.className='phase-ix';card.append(ix,node('h3',phaseNames[p.id]??p.id));
      for(const s of p.operations){const line=node('div');line.className='op';line.append(node('b',s.role));
        if(s.model){const m=node('code',[s.model,s.effort].filter(Boolean).join(' · '));m.className='op-model';line.append(m)}
        line.append(node('span',s.summary));
        for(const [on,text,cls] of [[s.callsModel,'调用模型','model'],[s.pause,'停下问你','pause'],[s.blind,'盲写隔离','blind']])if(on){const t=node('span',text);t.className='tag '+cls;line.append(t)}
        card.append(line)}
      timeline.append(card)});
    $('dry').replaceChildren(metrics,checks,timeline,details);
  },error=>{$('dry').replaceChildren(emptyState('彩排暂时无法完成',error));$('pauseHint').textContent='彩排尚无有效结果'});
  function choice(options,value,onChange){
    const s=node('select');for(const [key,text] of options)s.add(new Option(text,key));s.value=String(value);
    s.onchange=()=>onChange(s.value);return s;
  }
  function toggle(text,checked,changed){
    const input=node('input');input.type='checkbox';input.checked=checked;input.onchange=()=>changed(input.checked);
    const l=node('label');l.className='toggle';l.append(input,document.createTextNode(text));return l;
  }
  function setMode(v){
    w.extraAdvisorMode=v;w.stepsEnabled.auditPlan=v==='audit';if(v!=='off')w.stepsEnabled.multiPropose=true;render();
  }
  function draftChanged(){paintConnectivity();syncDirty();preview()}
  function focusFallbackLane(lane){
    onEnsureFlowTab?.();
    expandedFallbacks.add(lane);
    if(isRunView()){
      designOverride=true;
      inspectingNodeId=null;
      render();
    }else if(lane==='review')paintRail();else paintLanes();
    const host=document.querySelector(`[data-lane="${lane}"]`);
    host?.scrollIntoView?.({behavior:'smooth',block:'center'});
    const target=host?.querySelector?.('.fallback-add') ?? host?.querySelector?.('.fallback-trigger');
    target?.focus?.({preventScroll:true});
  }
  const fallbackReminder=createFallbackReminder({
    node,button,message,
    getWorkflow:()=>w,
    focusLane:focusFallbackLane,
    onMuteChange:()=>paintFailoverPolicy(),
  });
  function paintFailoverPolicy(){
    const cfg=w.failover;
    function numberField(text,key,max){
      const n=node('input');n.type='number';n.min=1;n.max=max;n.value=cfg[key];
      n.onchange=()=>{
        if(Number.isInteger(n.valueAsNumber)&&n.validity.valid&&n.value!==''){cfg[key]=n.valueAsNumber;draftChanged()}
        else{message(`${text}须为 1–${max} 的整数`,true);n.value=cfg[key]}
      };
      return label(`${text} (1-${max})`,n);
    }
    const guideBtn=button(fallbackReminder.isMuted()?'查看备用说明 / 恢复提醒':'查看备用切换说明',()=>fallbackReminder.openGuide());
    guideBtn.type='button';guideBtn.className='ghost';
    $('failoverPolicy').replaceChildren(toggle('启用备用模型切换',cfg.enabled,v=>{cfg.enabled=v;draftChanged()}),
      numberField('冷却分钟','cooldownMinutes',120),numberField('单次最多切换','maxSwitchesPerRun',10),
      label('无人值守兜底',choice([['stop','停止并等待确认'],['host','主控接管']],cfg.unattended,v=>{cfg.unattended=v;draftChanged()})),
      guideBtn);
  }
  let statusVersion=0;
  async function refreshFailover(){
    const panel=$('failoverStatus'),version=++statusVersion;
    if(!can('failover_status')){panel.textContent='当前控制台不支持读取备用状态';return}
    try{
      const {activeTakeovers,pendingDecisions}=await api('failover_status');
      if(version!==statusVersion)return;
      const rows=[];
      const describe=e=>`${e.agent} / ${e.model}${e.effort?' · '+e.effort:''}`;
      function card(item,to){
        const row=node('div');row.className='failover-card';rows.push(row);
        row.append(node('strong',`${item.lane}: ${describe(item.from)} → ${describe(to)}`));
        if(item.scopeKey)row.append(node('small',item.scopeKey));
        return row;
      }
      function action(row,text,name,args){
        row.append(button(text,async()=>{
          for(const b of row.querySelectorAll('button'))b.disabled=true;
          try{await api(name,args)}catch(e){message(e.message,true)}
          await refreshFailover();
        }));
      }
      for(const item of Object.values(activeTakeovers)){
        const row=card(item,item.to);row.classList.add('takeover');
        const {agent,model,effort}=item.from;
        action(row,'恢复主模型','failover_restore_primary',{agent,model,effort});
      }
      for(const item of pendingDecisions){
        const row=card(item,item.candidate);row.append(node('span',item.reason));
        for(const [decision,text] of [['approve','批准切换'],['host','主控接管'],['reject','拒绝']]){
          if(decision==='host'&&item.lane==='review')continue;
          action(row,text,'failover_decide',{approvalId:item.id,lane:item.lane,decision,candidate:item.candidate,
            ...(item.scopeKey!=null?{scopeKey:item.scopeKey}:{})});
        }
      }
      panel.replaceChildren(...(rows.length?rows:[node('small','当前没有备用接管或待确认事项。')]));
    }catch(e){if(version===statusVersion)panel.textContent='读取备用状态失败：'+e.message}
  }
  function paintPolicy(){
    $('presets').replaceChildren(...Object.entries(presetNames).map(([key,name])=>{
      const b=button('',()=>{Object.assign(w,structuredClone(presets[key]),{activePreset:key});editing=null;render()});
      b.append(node('strong',name),node('small',presetBlurbs[key]??''));
      b.setAttribute('aria-pressed',String(w.activePreset===key));return b;
    }));
    const fields=[label('扩展顾问列',choice(modes,w.extraAdvisorMode,setMode))];
    if(w.extraAdvisorMode==='audit'){
      const a=w.auditRounds,options=[['ask','默认 1 轮（分歧多时向我申请，最高 3 轮）'],['2','允许自动最多 2 轮'],['3','允许自动最多 3 轮']];
      const key=a.askBeforeExtraRound&&a.defaultRounds===1&&a.maxRounds===3?'ask':!a.askBeforeExtraRound&&a.defaultRounds===1&&a.maxRounds>=2?String(a.maxRounds):'custom';
      if(key==='custom')options.push([key,`当前策略：默认 ${a.defaultRounds} 轮，上限 ${a.maxRounds} 轮`]);
      fields.push(label('监督轮次',choice(options,key,v=>{if(v!=='custom'){w.auditRounds={defaultRounds:1,maxRounds:v==='ask'?3:Number(v),askBeforeExtraRound:v==='ask'};render()}})));
    }
    fields.push(label('自主权',choice([['L1','L1（每步问你）'],['L2','L2（拍板与合并问你，默认）'],['L3','L3（非高危自动推进）']],trustLevel,x=>{trustLevel=x;render()})),label('代码审查上限',choice([1,2,3,4,5].map(x=>[x,`${x} 轮`]),rounds,x=>{rounds=Number(x);syncDirty();preview()})));
    const ca=w.collabAdvice??={enabled:true,level:2,defaultAdvisor:'advisor1',cooldownMinutes:15,cooldownTurns:5};
    if(!Number.isInteger(ca.level))ca.level=ca.enabled===false?0:2;
    const advLabel=k=>{const l=w.lanes[k];return `${k==='advisor1'?'协同顾问 1':'协同顾问 2'}（${catalog[l.agent]?.label?.split(' ')[0]??l.agent} · ${l.model}）`};
    const advSel=choice([['advisor1',advLabel('advisor1')],['advisor2',advLabel('advisor2')]],ca.defaultAdvisor,v=>{ca.defaultAdvisor=v;syncDirty();preview()});
    advSel.disabled=ca.level===0;
    const effCoolText=()=>{
      const lv=collabLevels[ca.level]??collabLevels[2];
      if(lv.level===0)return '当前已关闭主动建议';
      if(lv.level===5)return '总是档无轮次与时间冷却（单任务 w0 仍生效）';
      const m=Math.max(1,Math.ceil((ca.cooldownMinutes??15)*lv.mult)),t=Math.max(1,Math.ceil((ca.cooldownTurns??5)*lv.mult));
      return `当前档实际冷却：${m} 分钟 / ${t} 轮`;
    };
    const sliderCard=node('div');sliderCard.className='collab-slider-card';
    const sliderHead=node('div');sliderHead.className='collab-slider-head';
    const curLv=collabLevels[ca.level]??collabLevels[2];
    const sliderVal=node('strong',`${curLv.name} · ${curLv.desc}`);
    sliderHead.append(node('span','主动建议协同'),sliderVal);
    const range=node('input');range.type='range';range.min='0';range.max='5';range.step='1';range.value=String(ca.level);range.className='collab-range';
    range.setAttribute('aria-label','主动建议协同档位');
    const ticks=node('div');ticks.className='collab-ticks';
    const tickEls=collabLevels.map(lv=>{const sp=node('span',lv.name);if(lv.level===ca.level)sp.className='active';ticks.append(sp);return sp});
    sliderCard.append(sliderHead,range,ticks);

    const pinnedList=Array.isArray(lexicon?.pinned)&&lexicon.pinned.length?lexicon.pinned:['不可逆','安全边界'];
    const lexView=()=>{
      const pinnedSet=new Set(pinnedList.map(w=>w.toLowerCase()));
      const builtins=Array.isArray(lexicon?.builtins)?lexicon.builtins:defaultBuiltins;
      const builtinSet=new Set(builtins.map(w=>w.toLowerCase()));
      const allMuted=Array.isArray(lexicon?.muted)?lexicon.muted:[];
      const activeMuted=allMuted.filter(x=>x?.enabled!==false);
      const disabledMuted=allMuted.filter(x=>x?.enabled===false);
      const mutedSet=new Set(activeMuted.map(x=>x.word.toLowerCase()));
      const allLearned=(Array.isArray(lexicon?.learned)?lexicon.learned:[]).filter(x=>x?.word&&!builtinSet.has(x.word.toLowerCase())&&!pinnedSet.has(x.word.toLowerCase()));
      const learnedSet=new Set(allLearned.map(x=>x.word.toLowerCase()));
      const activeBuiltins=builtins.filter(w=>!mutedSet.has(w.toLowerCase()));
      const activeLearned=allLearned.filter(x=>x.enabled!==false&&!mutedSet.has(x.word.toLowerCase()));
      const disabledLearned=allLearned.filter(x=>x.enabled===false&&!mutedSet.has(x.word.toLowerCase()));
      return {builtinSet,learnedSet,activeBuiltins,activeLearned,disabledLearned,activeMuted,disabledMuted};
    };
    const details=node('details');details.className='lex-details';details.open=lexOpen;
    details.ontoggle=()=>{lexOpen=details.open};
    const sumText=()=>{
      if(!can('collab_lexicon_get'))return `冷却设置 · ${ca.cooldownMinutes??15} 分·${ca.cooldownTurns??5} 轮`;
      const v=lexView();
      return `冷却与词库 · ${ca.cooldownMinutes??15} 分·${ca.cooldownTurns??5} 轮 · 生效 ${v.activeBuiltins.length+v.activeLearned.length} · 静音 ${v.activeMuted.length}`;
    };
    const summary=node('summary',sumText());
    const body=node('div');body.className='lex-body';
    const coolRow=node('div');coolRow.className='lex-cool-row';
    const coolNote=node('span',effCoolText());coolNote.className='lex-cool-note';
    const minIn=node('input');minIn.type='number';minIn.min='1';minIn.max='120';minIn.step='1';minIn.value=String(ca.cooldownMinutes??15);
    const turnIn=node('input');turnIn.type='number';turnIn.min='1';turnIn.max='20';turnIn.step='1';turnIn.value=String(ca.cooldownTurns??5);
    minIn.oninput=()=>{
      const raw=minIn.value.trim(),n=Number(raw),ok=raw!==''&&Number.isInteger(n)&&n>=1&&n<=120;
      minIn.setCustomValidity(ok?'':'冷却分钟须为 1–120 的整数');
      if(ok){ca.cooldownMinutes=n;coolNote.textContent=effCoolText();summary.textContent=sumText();syncDirty();preview()}
    };
    minIn.onblur=()=>{
      const raw=minIn.value.trim(),n=Number(raw);
      if(raw===''||!Number.isInteger(n)||n<1||n>120){minIn.value=String(ca.cooldownMinutes??15);minIn.setCustomValidity('');message('冷却分钟须为 1–120 的整数，已恢复上次有效值',true)}
    };
    turnIn.oninput=()=>{
      const raw=turnIn.value.trim(),n=Number(raw),ok=raw!==''&&Number.isInteger(n)&&n>=1&&n<=20;
      turnIn.setCustomValidity(ok?'':'冷却轮次须为 1–20 的整数');
      if(ok){ca.cooldownTurns=n;coolNote.textContent=effCoolText();summary.textContent=sumText();syncDirty();preview()}
    };
    turnIn.onblur=()=>{
      const raw=turnIn.value.trim(),n=Number(raw);
      if(raw===''||!Number.isInteger(n)||n<1||n>20){turnIn.value=String(ca.cooldownTurns??5);turnIn.setCustomValidity('');message('冷却轮次须为 1–20 的整数，已恢复上次有效值',true)}
    };
    coolRow.append(label('冷却分钟（1–120）',minIn),label('冷却轮次（1–20）',turnIn),coolNote);
    const pinRow=node('div');pinRow.className='lex-pinned';
    pinRow.append(node('span',`🔒 ${pinnedList.join(' · 🔒 ')} 始终保护，不会自动静音`));
    const runLexMutation=(fn,onSuccess)=>{
      lexInFlight++;lexEpoch++;
      const p=lexQueue.then(async()=>{
        const res=await fn();
        lexicon=res;lexEpoch++;onSuccess?.();lexPaintTags?.();
      });
      lexQueue=p.catch(()=>{});
      return p.finally(()=>{lexInFlight--;lexEpoch++});
    };
    const tagHolders={};
    const badge=(text,cls)=>{const b=node('span',text);b.className='lex-badge'+(cls?' '+cls:'');return b};
    const fillTags=secKey=>{
      const tags=tagHolders[secKey];if(!tags)return;
      const {builtinSet,learnedSet,activeBuiltins,activeLearned,disabledLearned,activeMuted,disabledMuted}=lexView();
      const els=[];
      if(secKey==='active'){
        const activeItems=[
          ...activeBuiltins.map(word=>({word,kind:'builtin',disabled:false})),
          ...activeLearned.map(it=>({word:it.word,kind:it.source==='manual'?'manual':'auto',disabled:false})),
          ...disabledLearned.map(it=>({word:it.word,kind:it.source==='manual'?'manual':'auto',disabled:true})),
        ];
        if(!activeItems.length)els.push(node('small','暂无生效触发词'));
        for(const it of activeItems){
          const tag=node('span');tag.className='lex-tag'+(it.disabled?' muted-tag':'');
          const wordKey=it.word.toLowerCase(),busy=pendingLexKeys.has(wordKey);
          const tagBadge=it.disabled?badge('已停用'):it.kind==='builtin'?badge('内置'):it.kind==='auto'?badge('自动','auto'):badge('✎');
          if(it.disabled){
            const enableBtn=button('',async()=>{
              if(pendingLexKeys.has(wordKey))return;
              pendingLexKeys.add(wordKey);enableBtn.disabled=true;delBtn.disabled=true;
              try{await runLexMutation(()=>api('collab_lexicon_update',{list:'learned',op:'toggle',word:it.word}),()=>message(`已重新启用触发词：${it.word}`))}
              catch(e){message(e.message,true)}
              finally{pendingLexKeys.delete(wordKey);lexPaintTags?.()}
            });
            enableBtn.type='button';enableBtn.disabled=busy;enableBtn.className='lex-restore';enableBtn.title='点击重新启用';
            enableBtn.append(node('span',it.word),tagBadge);
            const delBtn=button('×',async()=>{
              if(pendingLexKeys.has(wordKey))return;
              pendingLexKeys.add(wordKey);enableBtn.disabled=true;delBtn.disabled=true;
              try{await runLexMutation(()=>api('collab_lexicon_update',{list:'learned',op:'remove',word:it.word}),()=>message(`已删除触发词：${it.word}`))}
              catch(e){message(e.message,true)}
              finally{pendingLexKeys.delete(wordKey);lexPaintTags?.()}
            });
            delBtn.type='button';delBtn.disabled=busy;delBtn.className='lex-del';delBtn.title='删除该触发词';
            tag.append(enableBtn,delBtn);els.push(tag);continue;
          }
          const delBtn=button('×',async()=>{
            if(pendingLexKeys.has(wordKey))return;
            pendingLexKeys.add(wordKey);delBtn.disabled=true;
            const req=it.kind==='builtin'?{list:'muted',op:'add',word:it.word}:{list:'learned',op:'remove',word:it.word};
            const tip=it.kind==='builtin'?`已静音内置词：${it.word}`:`已删除触发词：${it.word}`;
            try{await runLexMutation(()=>api('collab_lexicon_update',req),()=>message(tip))}
            catch(e){message(e.message,true)}
            finally{pendingLexKeys.delete(wordKey);lexPaintTags?.()}
          });
          delBtn.type='button';delBtn.disabled=busy;delBtn.className='lex-del';
          delBtn.title=it.kind==='builtin'?'移入已静音词（不再触发建议）':'删除该触发词';
          tag.append(node('span',it.word),tagBadge,delBtn);els.push(tag);
        }
      }else{
        const mutedItems=[...activeMuted.map(it=>({...it,legacyOff:false})),...disabledMuted.map(it=>({...it,legacyOff:true}))];
        if(!mutedItems.length)els.push(node('small','暂无已静音词'));
        for(const it of mutedItems){
          const tag=node('span');tag.className='lex-tag muted-tag';
          const wordKey=it.word.toLowerCase(),busy=pendingLexKeys.has(wordKey);
          const willRestoreTrigger=!it.legacyOff&&(builtinSet.has(wordKey)||learnedSet.has(wordKey));
          const srcBadge=it.legacyOff?badge('已停用'):builtinSet.has(wordKey)?badge('内置'):it.source==='manual'?badge('✎'):badge('自动','auto');
          const actionText=it.legacyOff?'删除':willRestoreTrigger?'恢复':'解除';
          const toastText=it.legacyOff?`已删除旧记录：${it.word}`:willRestoreTrigger?`已恢复触发词：${it.word}`:`已解除静音：${it.word}`;
          const restoreBtn=button('',async()=>{
            if(pendingLexKeys.has(wordKey))return;
            pendingLexKeys.add(wordKey);restoreBtn.disabled=true;
            try{await runLexMutation(()=>api('collab_lexicon_update',{list:'muted',op:'remove',word:it.word}),()=>message(toastText))}
            catch(e){message(e.message,true)}
            finally{pendingLexKeys.delete(wordKey);lexPaintTags?.()}
          });
          restoreBtn.type='button';restoreBtn.disabled=busy;restoreBtn.className='lex-restore';
          restoreBtn.title=it.legacyOff?'点击移除旧静音记录':willRestoreTrigger?'点击恢复触发':'点击解除静音';
          restoreBtn.append(node('span',it.word),srcBadge,node('small',actionText));
          tag.append(restoreBtn);els.push(tag);
        }
      }
      tags.replaceChildren(...els);
    };
    lexPaintTags=()=>{summary.textContent=sumText();fillTags('active');fillTags('muted')};
    const renderWordSec=(secKey,listName,title,hint,placeholder)=>{
      const sec=node('div');sec.className='lex-sec';
      const head=node('div');head.className='lex-sec-head';
      head.append(node('strong',title),node('small',hint));
      const tags=node('div');tags.className='lex-tags';tagHolders[secKey]=tags;fillTags(secKey);
      const addRow=node('div');addRow.className='lex-add';
      const addInput=node('input');addInput.placeholder=placeholder;addInput.value=lexDrafts[listName]??'';
      addInput.oninput=()=>{lexDrafts[listName]=addInput.value};
      const submitAdd=async()=>{
        const word=addInput.value.trim();if(!word){message('请输入有效词条',true);return}
        addBtn.disabled=true;
        try{await runLexMutation(()=>api('collab_lexicon_update',{list:listName,op:'add',word}),()=>{if((lexDrafts[listName]??'').trim()===word){lexDrafts[listName]='';if(addInput.isConnected)addInput.value=''}message(listName==='learned'?`已启用触发词：${word}`:`已静音词条：${word}`)})}
        catch(e){message(e.message,true)}
        finally{addBtn.disabled=false}
      };
      const addBtn=button('添加',submitAdd);addBtn.type='button';
      addInput.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.isComposing&&e.keyCode!==229){e.preventDefault();submitAdd()}});
      addRow.append(addInput,addBtn);
      sec.append(head,tags,addRow);return sec;
    };
    const foot=node('div');foot.className='lex-foot';
    const resetAuto=button('重置自动词库',async()=>{
      resetAuto.disabled=true;
      try{await runLexMutation(()=>api('collab_lexicon_reset',{includeManual:false}),()=>message('已重置自动学习与静音词条（保留手动词条）'))}
      catch(e){message(e.message,true)}
      finally{resetAuto.disabled=false}
    });resetAuto.type='button';resetAuto.className='ghost';
    const resetAll=button('全部清空（含手动）',async()=>{
      resetAll.disabled=true;
      try{await runLexMutation(()=>api('collab_lexicon_reset',{includeManual:true}),()=>message('已清空全部自定义与自动词库'))}
      catch(e){message(e.message,true)}
      finally{resetAll.disabled=false}
    });resetAll.type='button';resetAll.className='ghost';
    foot.append(resetAuto,resetAll);
    body.append(coolRow);
    if(can('collab_lexicon_get'))body.append(
      pinRow,
      renderWordSec('active','learned','当前生效触发词','内置词点 × 移入静音，自动/手动词点 × 删除；跨对话采纳 3 次自动晋升','手动添加触发词…'),
      renderWordSec('muted','muted','已静音词','跨对话连续 3 次 w0（且满 24h）自动静音；点击可恢复触发、解除静音或删除旧记录','手动添加静音词…'),
      foot
    );
    details.append(summary,body);

    range.oninput=()=>{
      const n=Number(range.value);
      if(!Number.isInteger(n)||n<0||n>5)return;
      ca.level=n;ca.enabled=n>0;
      const lv=collabLevels[n];
      sliderVal.textContent=`${lv.name} · ${lv.desc}`;
      tickEls.forEach((sp,idx)=>sp.classList.toggle('active',idx===n));
      advSel.disabled=n===0;
      coolNote.textContent=effCoolText();
      syncDirty();preview();
    };

    fields.push(sliderCard,label('主动协同顾问',advSel),details);
    $('policy').replaceChildren(...fields);
    const cfg=w.longRun.hosts.antigravity;
    const min=node('input');min.type='number';min.min=1;min.max=20;min.value=cfg.minBatches;
    min.onchange=()=>{
      if(!Number.isInteger(min.valueAsNumber)||!min.validity.valid){message('最少批次数须为 1–20 的整数',true);min.value=cfg.minBatches;return}
      cfg.minBatches=min.valueAsNumber;draftChanged();
    };
    $('longRunPolicy').replaceChildren(
      toggle('长任务自动建议 /goal 续跑',cfg.enabled,v=>{cfg.enabled=v;draftChanged();if(v)fallbackReminder.maybePrompt('long_run')}),label('最少批次数',min),
      toggle('自动复制指令到剪贴板',cfg.clipboard,v=>{cfg.clipboard=v;draftChanged()}),
      button('复制 /goal 指令',async()=>{
        const command='/goal 按当前已批准路线顺序自主推进全部批次（全程过闸本地提交）';
        if(await copyTextWithFallback(command,{api,message,title:'复制 /goal 指令',okText:'已复制 /goal 指令'}))fallbackReminder.maybePrompt('long_run');
      }));
    paintFailoverPolicy();
  }
  function probeTargets(){
    const ag=availability?.agents??{};
    return Object.keys(extNames).filter(k=>k==='gemini'?ag[k]?.cliAvailable===true:ag[k]?.label!=='未安装');
  }
  function paintConnectivity(){
    const bar=$('connBar');if(!bar)return;
    const left=node('div');left.className='conn-left';
    const title=node('span','代理连通');title.className='conn-title';left.append(title);
    const ag=availability?.agents??{};
    const chip=(name,info)=>{
      const st=info?.status??'untested';
      const el=node('span');el.className='conn-chip '+st;
      const g=node('span',info?.glyph??'○');g.className='glyph';
      const extra=st==='ok'&&Number.isFinite(info?.latencyMs)?((info.claudeMode==='background'?'官方客户端 · ':'')+fmtDuration(info.latencyMs)):st==='fail'?(info?.label||'未连接'):(info?.label||'未测试');
      el.append(g,document.createTextNode(name),node('small',extra));
      if(info?.reason)el.title=info.reason;
      else if(info?.observedModel)el.title='实测型号：'+info.observedModel;
      return el;
    };
    left.append(chip(hostInfo?.kind==='codex'?'Codex 主控':hostInfo?.label||'当前宿主',{...ag.host,status:'ok',glyph:'●',label:'本机主控',reason:'此窗口正在运行经纬。这里只标识主控位置，模型连通性见下方各代理。'}));
    const testable=probeTargets();
    const actions=node('div');actions.className='conn-actions';
    if(availability?.checkedAt){const tm=node('span','上次测试 '+fmtTime(availability.checkedAt));tm.className='conn-meta';actions.append(tm)}
    const maxCalls=probeCallLimit({...draftProbeOptions(w),agents:testable});
    const probeLabel='连通测试 · 外发固定词（最多 '+maxCalls+' 次）';
    const healthButton=$('probeHealthBtn');
    if(healthButton){healthButton.textContent=probeLabel;healthButton.disabled=probing||!testable.length;}
    const probeBtn=button(probing?'正在测试连通…':probeLabel,async()=>{
      if(probing||!runProbe)return;
      await runProbe(testable).catch(()=>{});
    });
    probeBtn.disabled=probing||!testable.length;if(!probing&&!availability?.testedExternalCount)probeBtn.className='primary';
    actions.append(probeBtn);
    bar.replaceChildren(left,actions);

    const banner=$('degradeBanner');if(!banner)return;
    const allDown=Boolean(availability?.allExternalUnavailable);
    const activeLanes=[w.lanes.master,w.lanes.advisor1,w.lanes.builder,...(w.extraAdvisorMode!=='off'?[w.lanes.advisor2]:[]),...(w.deliveryEnabled.review?[w.delivery.review]:[])];
    const anyFailed=activeLanes.some(l=>l.agent!=='host'&&ag[l.agent]?.status==='fail');
    if(allDown||anyFailed){
      banner.hidden=false;
      const text=allDown?'⚠ 全部外部代理未连接，已自动降级为单主控模式（主控兼任顾问、代码实现与自检，不阻断运行）；排查后点击「连通测试」即可恢复。':'⚠ 部分已选代理未连接，执行时对应岗位将自动回退到主控宿主；你也可以在下方直接切换为已连通代理。';
      banner.replaceChildren(node('span',text));
    }else{banner.hidden=true;banner.replaceChildren()}
  }
  function modelEntriesFor(agent){
    const info=catalog[agent];
    if(Array.isArray(info?.entries)&&info.entries.length)return info.entries;
    return (info?.models??['auto']).map(id=>({id,label:id,group:agent==='host'?'默认':'内置参考'}));
  }
  function defaultModelFor(agent){
    const entries=modelEntriesFor(agent);
    if(agent==='gemini'&&catalog.gemini?.cliIds?.length){
      const ids=catalog.gemini.cliIds;
      return ids.includes('gemini-4-neon-low')?'gemini-4-neon-low':ids[0];
    }
    return entries.find(e=>e.source==='builtin')?.id??entries[0]?.id??catalog[agent]?.models?.[0]??'auto';
  }
  function buildModelSelect({agent,value,onChange,bindPicker,allowBlank=false,blankLabel='跟随实现岗位（默认）'}){
    const picker=createModelPicker({
      agent,
      agentInfo:catalog[agent],separateVariant:agent==="gemini"&&!!bindPicker,
      value,
      allowBlank,
      blankLabel,
      message,
      onChange,
      onSaveCustom:agent==='host'?null:async next=>{
        const res=await api('save_custom_model',{agent,model:next});
        if(res.modelCatalog){catalog=res.modelCatalog;onCatalog?.(catalog)}
        message(`已保存自定义型号：${next}`);
        return catalog[agent];
      },
      onSaveSettled:flushDeferredBg,
    });
    bindPicker?.(picker);
    return picker.el;
  }
  function buildHostTierSelect({value,onChange,allowBlank=false,blankLabel='跟随实现岗位（默认）',readOnlyMaster=false}){
    const wrap=node('div');wrap.className='model-pick';
    const sel=node('select');
    if(readOnlyMaster){
      sel.add(new Option('跟随聊天窗口（auto）','auto'));
      sel.value='auto';sel.disabled=true;
      const note=node('small',`由 ${hostInfo?.label||'当前宿主'} 聊天框决定，MCP 无法强改`);
      note.className='rail-note';
      wrap.append(sel,note);return wrap;
    }
    if(allowBlank)sel.add(new Option(blankLabel,''));
    const tiers=Array.isArray(hostInfo?.tiers)&&hostInfo.tiers.length?hostInfo.tiers:defaultHostTiers;
    const seen=new Set(tiers.map(t=>t.id));
    if(value&&!seen.has(value))sel.add(new Option(`${value}（当前配置）`,value));
    for(const t of tiers)sel.add(new Option(t.label,t.id));
    sel.value=String(value??(allowBlank?'':'auto'));
    const mapNote=node('small');mapNote.className='lane-tip';
    const syncMap=()=>{
      const hit=tiers.find(t=>t.id===sel.value);
      if(hit?.mapped){mapNote.hidden=false;mapNote.textContent=`自动映射为 ${hostInfo?.label||'当前宿主'}：${hit.effective}`}
      else{mapNote.hidden=true;mapNote.textContent=''}
    };
    syncMap();
    sel.onchange=()=>{syncMap();onChange(sel.value)};
    wrap.append(sel,mapNote);return wrap;
  }
  function reconcileEffort(ref,key,options,agentChanged=false){
    const prev=ref[key];ref[key]=nextEffort(prev,options,agentChanged);
    if(prev&&!ref[key]&&!agentChanged)message('新型号不支持原思考程度，已恢复默认');
  }
  const backendOptions=()=>resolveEffortOptions(w.lanes.builder.agent,w.nodes.backend.overrideModel||w.lanes.builder.model,catalog);
  // Keep the model trigger mounted (and focused) while replacing its effort options.
  function modelEffortRow(id,ref,onPrimaryChange=draftChanged){
    const backend=id==='backend',agent=backend?w.lanes.builder.agent:ref.agent;
    const modelKey=backend?'overrideModel':'model',key=backend?'overrideEffort':'effort';
    const options=()=>backend?backendOptions():resolveEffortOptions(agent,ref.model,catalog);
    const select=node('select'),blankLabel='跟随实现岗位（默认）';
    let activePicker;
    const paint=()=>{
      if(agent==='gemini'){
        select.title='';
        select.onchange=null;
        if(bindVariant(select,catalog.gemini,ref[modelKey],v=>{
          activePicker.setValue(v,catalog.gemini);onChange(v);
        }))return;
      }
      const o=options();select.disabled=!o.supported;
      select.replaceChildren(new Option(o.disabledLabel??(backend?blankLabel:defaultEffortLabel(o)),''));
      for(const level of o.levels)select.add(new Option(level,level));
      if(o.supported&&ref[key]&&!o.levels.includes(ref[key])){
        const saved=new Option(`${ref[key]}（当前配置）`,ref[key]);saved.disabled=true;select.add(saved);
      }
      select.value=o.supported?(ref[key]??''):'';
    };
    select.onchange=()=>{ref[key]=select.value;onPrimaryChange()};
    const onChange=v=>{
      ref[modelKey]=v;reconcileEffort(ref,key,options());paint();
      if(id==='builder'){
        reconcileEffort(w.nodes.backend,'overrideEffort',backendOptions());
        if(editing==='backend')paintEditor();
      }
      if(backend||id==='builder')syncBadge();
      onPrimaryChange();
    };
    const props={agent,bindPicker:p=>{activePicker=p},value:ref[modelKey],allowBlank:backend,blankLabel,readOnlyMaster:id==='master',onChange};
    const picker=agent==='host'?buildHostTierSelect(props):buildModelSelect(props);
    paint();
    const row=node('div');row.className='model-effort-row'+(agent==='gemini'?' agy':'');
    const modelLabel=backend?'覆盖实现模型（可选）':agent==='host'&&id!=='master'?'子代理档位':'模型';
    row.append(label(modelLabel,picker),label(agent==='gemini'?'档位 / 版本':backend?'覆盖思考程度':'思考程度',select));return row;
  }
  const expandedFallbacks=new Set();
  function fallbackEditor(lane,ref){
    const box=node('div'),rows=node('div'),list=ref.fallbacks;
    const blocked=lane==='master'&&ref.agent==='host';
    const agents=['codex','claude','dsh',...(lane==='review'?[]:['gemini','host'])];
    const trigger=button('',()=>{if(expandedFallbacks.has(lane))expandedFallbacks.delete(lane);else expandedFallbacks.add(lane);paint()});
    trigger.className='fallback-trigger';
    trigger.disabled=blocked;if(blocked)box.title=trigger.title='宿主担任主控时不能配置备用模型';
    function changed(){
      for(const fb of list)if(fallbackLockReason(ref,fb))fb.costGuard='ask';
      paint();draftChanged();
    }
    function paint(){
      const open=!blocked&&expandedFallbacks.has(lane);
      trigger.textContent=`备用 (${list.length}) ${open?'▴':'▾'}`;trigger.setAttribute('aria-expanded',String(open));
      closeActiveModelPicker(rows);rows.replaceChildren();if(!open)return;
      list.forEach((fb,i)=>{
        const row=node('div');row.className='fallback-row';
        const last=i===list.length-1,host=fb.agent==='host';
        const agent=choice(agents.filter(a=>a!=='host'||last).map(a=>[a,a==='gemini'?'Antigravity':a]),fb.agent,a=>{
          if(lane==='advisor1')onFallbackSelection?.(false);
          Object.assign(fb,{agent:a,model:a==='host'?'auto':defaultModelFor(a),effort:'',costGuard:'ask'});changed();
        });
        const model=host?choice([['auto','auto']],'auto',()=>{}):buildModelSelect({agent:fb.agent,value:fb.model,onChange:v=>{
          if(lane==='advisor1')onFallbackSelection?.(fb.agent==='gemini'&&catalog.gemini?.directory==='live'&&!!catalog.gemini.cliIds?.includes(v));
          fb.model=v;reconcileEffort(fb,'effort',resolveEffortOptions(fb.agent,v,catalog));changed();
        }});
        if(host)model.disabled=true;
        const opts=resolveEffortOptions(fb.agent,fb.model,catalog);
        const levels=[...new Set([...opts.levels,...(opts.supported&&fb.effort?[fb.effort]:[])])];
        const effort=choice([['',opts.disabledLabel??defaultEffortLabel(opts)],...levels.map(v=>[v,v])],fb.effort,v=>{fb.effort=v;changed()});
        effort.disabled=!opts.supported;
        if(fb.agent==='gemini')bindVariant(effort,catalog.gemini,fb.model,v=>{
          if(lane==='advisor1')onFallbackSelection?.(catalog.gemini?.directory==='live'&&!!catalog.gemini.cliIds?.includes(v));
          fb.model=v;fb.effort='';changed();
        });
        const lock=fallbackLockReason(ref,fb);
        const guard=choice([['ask',lock?'🔒 需确认':'需确认'],['auto','自动降级']],lock?'ask':fb.costGuard,v=>{fb.costGuard=v;changed()});
        guard.disabled=Boolean(lock);guard.title=lock;
        row.append(label('备用代理',agent),label('备用模型',model),label(fb.agent==='gemini'?'档位 / 版本':'思考程度',effort),label('费用策略',guard));
        const tools=node('div');tools.className='fallback-tools';
        for(const [delta,text,disabled] of [[-1,'↑',!i||host],[1,'↓',last||list[i+1]?.agent==='host']]){
          const b=button(text,()=>{[list[i],list[i+delta]]=[list[i+delta],list[i]];changed()});
          b.disabled=disabled;b.setAttribute('aria-label',delta<0?'上移备用':'下移备用');tools.append(b);
        }
        const del=button('✕',()=>{if(lane==='advisor1')onFallbackSelection?.(false);list.splice(i,1);changed()});del.setAttribute('aria-label','删除备用');tools.append(del);
        row.append(tools);rows.append(row);
      });
      const add=button('+ 添加备用',()=>{
        const used=[ref,...list];
        const a=agents.find(a=>a!=='host'&&!used.some(f=>f.agent===a&&f.model===defaultModelFor(a)&&!f.effort))??agents[0];
        const i=list.at(-1)?.agent==='host'?list.length-1:list.length;
        list.splice(i,0,{agent:a,model:defaultModelFor(a),effort:'',costGuard:'ask'});changed();
      });
      add.className='fallback-add';
      add.disabled=list.length>=3;rows.append(add);
    }
    paint();box.append(trigger,rows);return {el:box,primaryChanged:changed};
  }
  function assignment(parent,id,ref){
    const ag=availability?.agents??{};
    const s=node('select');
    for(const [k,c] of Object.entries(catalog)){
      const st=ag[k],glyph=st?.glyph??'○',statusText=st?.status==='fail'?' · '+(st.label||'未连接'):st?.status==='ok'&&k!=='host'?' · 已连通':'';
      const baseLabel=k==='host'?hostLabelFor(id):c.label;
      const opt=new Option(`${glyph} ${baseLabel}${statusText}`,k);
      if(st?.status==='fail'&&k!==ref.agent)opt.disabled=true;
      s.add(opt);
    }
    s.value=String(ref.agent);
    s.onchange=()=>{
      const prevAgent=ref.agent;
      ref.agent=s.value;
      if(id==='master'&&ref.agent==='host')ref.fallbacks=[];
      ref.model=s.value==='host'?'auto':defaultModelFor(s.value);
      if(id==='builder')resetBuilderOverrides(w.nodes.backend,prevAgent,ref.agent);
      reconcileEffort(ref,'effort',resolveEffortOptions(ref.agent,ref.model,catalog),true);
      for(const fb of ref.fallbacks)if(fallbackLockReason(ref,fb))fb.costGuard='ask';
      render();
    };
    const editor=fallbackEditor(id,ref);
    parent.append(label('代理',s),modelEffortRow(id,ref,editor.primaryChanged),editor.el);
    if(ref.agent!=='host'&&ag[ref.agent]?.status==='fail'){
      parent.classList.add('lane-degraded');
      const note=node('small',`⊘ ${ag[ref.agent].label||'未连接'} · 本次将回退到主控宿主`);
      note.className='lane-degrade-note';if(ag[ref.agent].reason)note.title=ag[ref.agent].reason;
      parent.append(note);
    }
  }
  function syncBadge(){const badge=$('build-model');if(badge)badge.textContent=w.nodes.backend.overrideModel||w.lanes.builder.model}
  function editNode(id){
    inspectingNodeId=null;editing=id;paintEditor();$('editor').scrollIntoView({block:'nearest'});$('editor').querySelector('input')?.focus();
  }
  function inspectNode(id){
    editing=null;inspectingNodeId=id;paintEditor();$('editor').scrollIntoView({block:'nearest'});
  }
  function isRunView(){return Boolean(liveRun&&!designOverride)}
  function paintBanner(){
    paintRunBanner($('runBanner'),liveRun,{
      designMode:designOverride,
      onToggleDesign:next=>{
        designOverride=next;
        if(designOverride)inspectingNodeId=null;else editing=null;
        paintBanner();paintLanes();paintRail();paintEditor();
      },
    });
  }
  function paintEditor(){
    const panel=$('editor');panel.replaceChildren();
    if(!editing&&isRunView()&&inspectingNodeId){
      const step=(liveRun.steps??[]).find(s=>s.nodeId===inspectingNodeId);
      if(step){
        paintStepInspector(panel,step,liveRun,{
          canEditBlueprint:Object.hasOwn(w.nodes,inspectingNodeId),
          onEditBlueprint:id=>editNode(id),
          onSendCmd,
          onCancelJob,
          onClose:()=>{inspectingNodeId=null;paintEditor()},
        });
        return;
      }
      inspectingNodeId=null;
    }
    panel.hidden=!editing;if(!editing)return;
    const ref=w.nodes[editing];panel.append(node('h3','编辑节点 · '+ref.title));
    for(const [k,text] of [['title','标题'],['sub','说明']]){
      const input=node(k==='sub'?'textarea':'input');input.value=ref[k];input.oninput=()=>{ref[k]=input.value;paintLanes();syncDirty();preview()};panel.append(label(text,input));
    }
    if(editing==='backend')panel.append(modelEffortRow('backend',ref));
    const done=button('完成编辑',()=>{editing=null;paintEditor()});done.className='primary';
    const foot=node('div');foot.className='editor-foot';foot.append(done);panel.append(foot);
  }
  function paintLanes(){
    const mode=w.extraAdvisorMode,s=w.stepsEnabled,runView=isRunView();
    const stepMap=runView?new Map((liveRun.steps??[]).map(st=>[st.nodeId,st])):null;
    const hasLiveStep=(...ids)=>Boolean(runView&&ids.some(id=>{const st=stepMap?.get(id);return st&&st.status!=='skipped'}));
    const showAdv2=mode!=='off'||hasLiveStep('adv2Plan','auditNode');
    const effMode=mode!=='off'?mode:(hasLiveStep('auditNode')?'audit':hasLiveStep('adv2Plan')?'parallel':'off');
    const renderedSteps=new Set();
    const columns=[['user','我'],['master','主控岗位'],['advisor1',effMode==='parallel'?'协同顾问 A':'协同顾问'],...(showAdv2?[['advisor2',effMode==='audit'?'监督顾问':'协同顾问 B']]:[]),['builder','代码实现']];
    const grid=$('lanes');grid.className=showAdv2?'extra':'';grid.replaceChildren();
    function row(){const el=node('div');el.className='swim-row';grid.append(el);return el}
    const head=row();columns.forEach(([key,name],index)=>{
      const cell=node('div');cell.className='lane-head';if(key!=='user')cell.dataset.lane=key;const t=node('div');t.className='lane-title';
      const ix=node('span',`列 ${index}`);ix.className='lane-ix';const nm=node('strong',name);nm.className='lane-name';t.append(ix,nm);cell.append(t);
      if(key!=='user')assignment(cell,key,w.lanes[key]);
      if(key==='master'){
        const add=button(mode==='off'?'＋ 添加协同 / 监督顾问':mode==='audit'?'× 移除监督顾问':'× 移除协同顾问',()=>setMode(mode==='off'?'parallel':'off'));add.className='ghost lane-add';cell.append(add);
        if(w.lanes.master.agent!=='host'){const tip=node('small','CLI 代理会多一次转发，可能增加延迟。');tip.className='lane-tip';cell.append(tip)}
      }head.append(cell);
    });
    function dynCard(st){
      renderedSteps.add(st.nodeId);
      const eff=effectiveStatus(st),b=button(st.title||st.nodeId,()=>inspectNode(st.nodeId));
      b.className=`lane-node${st.dynamic?' dyn-card':''} ${STATUS_META[eff]?.cls??'st-pending'}`;
      if(st.summary||st.error)b.append(node('small',(st.error||st.summary).slice(0,80)));
      b.append(statusTag(eff));
      return b;
    }
    function band(title,cells,step){
      const line=row();for(const [lane] of columns){
        const cell=node('div');line.append(cell);
        if(lane==='user'){
          if(step)cell.append(toggle(title,s[step],v=>{s[step]=v;render()}));else cell.append(node('span',title));cell.className='row-label';
        }
        for(const key of cells[lane]||[]){
          const ref=w.nodes[key],liveStep=stepMap?.get(key);
          if(liveStep)renderedSteps.add(key);
          const cardTitle=liveStep?(liveStep.title||ref.title):ref.title;
          const cardSub=liveStep?(liveStep.error||liveStep.summary||liveStep.observedModel||liveStep.configuredModel||ref.sub):ref.sub;
          const b=button(cardTitle,()=>liveStep?inspectNode(key):editNode(key));
          b.className='lane-node';b.append(node('small',String(cardSub).slice(0,100)));
          if(key==='backend'){
            const modelLabel=liveStep?(liveStep.observedModel||liveStep.configuredModel||''):(ref.overrideModel||w.lanes.builder.model);
            if(modelLabel){const badge=node('small',modelLabel);badge.className='badge';badge.id='build-model';b.append(badge)}
          }
          if(liveStep){
            const eff=effectiveStatus(liveStep);
            b.classList.add(STATUS_META[eff]?.cls??'st-pending');
            b.append(statusTag(eff));
          }else if(step&&!s[step]&&step!=='multiPropose'){b.classList.add('inactive')}
          cell.append(b);
          if(runView){
            for(const ds of liveRun.steps??[])if(ds.dynamic&&ds.parentNodeId===key&&!renderedSteps.has(ds.nodeId))cell.append(dynCard(ds));
          }
        }
      }
    }
    const showMulti=s.multiPropose||hasLiveStep('adv1Plan','adv2Plan','synth1');
    const showAudit=effMode==='audit'||hasLiveStep('auditNode','revisePlan');
    const showRevise=(effMode==='audit'&&s.auditPlan)||hasLiveStep('revisePlan');
    const showVerify=s.build||hasLiveStep('verify');
    band('需求',{user:['userNeed'],master:['intake']});
    band('多路各出一份',{master:['masterPlan'],advisor1:showMulti?['adv1Plan']:[],advisor2:showMulti&&effMode==='parallel'?['adv2Plan']:[]},'multiPropose');
    if(!showMulti)grid.lastChild.children[1].prepend(node('small','日常单方案'));
    if(showMulti)band('对比合成',{master:['synth1']});
    if(showAudit){
      band('拍板前审查',{advisor2:['auditNode']},'auditPlan');if(showRevise)band('回应意见',{master:['revisePlan']});
    }
    band('人工确认',{user:['gate']},'gate');band('设计互审',{master:['design'],advisor1:['designRev']},'design');
    band('开发派活',{master:['spec'],builder:['backend']},'build');if(showVerify)band('独立核验',{master:['verify']});
    if(runView){
      const extraSteps=(liveRun.steps??[]).filter(ds=>!String(ds.nodeId).startsWith('delivery:')&&!renderedSteps.has(ds.nodeId)&&(ds.dynamic||ds.status!=='skipped'));
      if(extraSteps.length){
        const line=row(),colKeys=columns.map(([k])=>k);
        for(const [lane] of columns){
          const cell=node('div');line.append(cell);
          if(lane==='user'){cell.append(node('span','运行追加'));cell.className='row-label';}
          for(const ds of extraSteps){
            const targetLane=colKeys.includes(ds.lane)?ds.lane:'master';
            if(targetLane===lane)cell.append(dynCard(ds));
          }
        }
      }
    }
  }
  function paintRail(){
    const hookText={installed:'已安装',chained:'已链式接入',not_installed:'未安装'};
    const runView=isRunView(),stepMap=runView?new Map((liveRun.steps??[]).map(st=>[st.nodeId,st])):null;
    $('rail').replaceChildren(...Object.entries(w.delivery).map(([key,step])=>{
      const liveStep=stepMap?.get('delivery:'+key);
      const eff=liveStep?effectiveStatus(liveStep):null;
      const cell=node('div');cell.className='rail-step'+(w.deliveryEnabled[key]?'':' inactive')+(eff?' '+(STATUS_META[eff]?.cls??''):'');
      cell.append(toggle(step.title,w.deliveryEnabled[key],v=>{w.deliveryEnabled[key]=v;render()}));
      if(liveStep){
        cell.append(statusTag(eff));
        const ibtn=button('查看运行详情',()=>inspectNode('delivery:'+key));
        ibtn.type='button';ibtn.className='ghost rail-run-btn';
        cell.append(ibtn);
      }
      if(key==='review'){
        cell.dataset.lane='review';
        assignment(cell,'review',step);
        const trig=step.trigger??'over_budget';
        cell.append(label('审查触发',choice([['over_budget','超额或改核心文件时（默认）'],['always','每次提交都审']],trig,v=>{step.trigger=v;render()})));
        const budget=node('input');budget.type='number';budget.min='10';budget.max='500';budget.step='10';budget.value=String(step.directBudgetLines??80);
        budget.disabled=trig==='always';
        budget.oninput=()=>{const n=Number(budget.value);if(Number.isInteger(n)&&n>=10&&n<=500){step.directBudgetLines=n;syncDirty();preview()}};
        cell.append(label('免审改动上限（行）',budget));
        const tip=node('small','按有效增删行计，不含 dist/锁文件/test；改核心文件或新增 core 模块一律先审');tip.className='rail-note';cell.append(tip);
        if(can('install_git_hook')){
          const hrow=node('div');hrow.className='hook-row';
          const hstat=node('span',`提交钩子：${hookText[hookInfo?.status]??'未安装'}`);hstat.className='pill '+(hookInfo?.status==='not_installed'?'muted':'ok');
          const hbtn=button(hookInfo?.status==='not_installed'?'安装提交钩子':'更新钩子',async()=>{
            hbtn.disabled=true;
            const version=settingsVersion;
            try{const repoPath=getRepoPath?.();const res=await api('install_git_hook',repoPath?{repoPath}:{});if(version!==settingsVersion)return;hookInfo=res;paintRail();message('commit-msg 提交钩子已就绪（'+res.status+'）')}
            catch(e){message(e.message,true);hbtn.disabled=false}
          });
          hrow.append(hstat,hbtn);cell.append(hrow);
        }
      }
      if(step.askOnL2){const n=node('small',trustLevel==='L3'?'L3 已授权自动推进':'L1 / L2 下先问再干');n.className='rail-note'+(trustLevel==='L3'?'':' ask');cell.append(n)}return cell;
    }));
  }
  function flushDeferredBg(){
    if(!deferredBgRefresh||isModelPickerSaving()||isPickerOpen())return;
    const triggers=()=>Array.from(document.querySelectorAll('.mp-trigger'));
    const focus=triggers().indexOf(document.activeElement);
    deferredBgRefresh=false;paintConnectivity();paintPolicy();paintLanes();paintRail();paintEditor();preview();
    if(focus>=0&&document.activeElement===document.body)triggers()[focus]?.focus({preventScroll:true});
  }
  function setHookStatus(next){if(next){hookInfo=next;paintRail()}}
  function setAvailability(next){if(!next||JSON.stringify(next)===JSON.stringify(availability))return;availability=next;paintConnectivity();if(isModelPickerSaving()||isPickerOpen()){deferredBgRefresh=true;return}closeActiveModelPicker();paintLanes();paintRail();preview()}
  function setCatalog(next){if(!next||JSON.stringify(next)===JSON.stringify(catalog))return;catalog=next;if(isModelPickerSaving()||isPickerOpen()){deferredBgRefresh=true;return}closeActiveModelPicker();paintPolicy();paintLanes();paintRail();paintEditor()}
  function setHostInfo(next){if(!next||JSON.stringify(next)===JSON.stringify(hostInfo))return;hostInfo=next;paintConnectivity();if(isModelPickerSaving()||isPickerOpen()){deferredBgRefresh=true;return}closeActiveModelPicker();paintLanes();paintRail();paintEditor()}
  function getLexEpoch(){return lexInFlight>0?-1:lexEpoch}
  function setLexicon(next,expectedEpoch){
    if(!next||lexInFlight>0||(expectedEpoch!==undefined&&expectedEpoch!==lexEpoch)||JSON.stringify(next)===JSON.stringify(lexicon))return;
    lexicon=next;
    lexPaintTags?.();
  }
  function setLiveRun(next){
    const prevId=liveRun?.runId??null;
    liveRun=next||null;
    if(prevId&&liveRun?.runId!==prevId)inspectingNodeId=null;
    if(liveRun&&liveRun.runId!==prevId&&['running','blocked'].includes(liveRun.status)&&!editing){
      designOverride=false;
    }
    paintBanner();
    if(isModelPickerSaving()||isPickerOpen()){deferredBgRefresh=true;return}
    if(isRunView()){
      closeActiveModelPicker($('lanes'));
      closeActiveModelPicker($('rail'));
      paintLanes();paintRail();
      if(!editing)paintEditor();
    }else if(!liveRun){
      inspectingNodeId=null;
      paintLanes();paintRail();
      if(!editing)paintEditor();
    }
  }
  function tickLiveClock(){
    if(!liveRun||!['running','blocked'].includes(liveRun.status))return;
    paintBanner();
    if(!editing&&isRunView()&&inspectingNodeId)paintEditor();
  }
  function setProbing(on){probing=Boolean(on);paintConnectivity()}
  async function writeSettings(reset){
    if(saving)return false;
    const draft=snapshot(),settings=JSON.parse(draft);
    const patch=reset?{workflow:{},trustLevel:null,maxReviewRounds:null}:
      scoped?projectSettingsPatch(JSON.parse(savedSnapshot),settings,projectOverride.workflow):settings;
    if(!Object.keys(patch).length)return true;
    const buttons=['saveFlow','saveFlowTop','inheritSettings'].map($).filter(Boolean);
    saving=true;
    buttons.forEach(b=>{b.disabled=true});
    if(reset)$('flow').inert=true;
    try{
      const r=await api('update_workflow',scoped?{...patch,expectedOverride:projectOverride}:patch);
      if(scoped)projectOverride=r.projectOverride;
      if(reset){
        loadSettings(r.pipeline,r.pipeline.workflow,r.path);
        render();void refreshFailover();
      }else{
        savedSnapshot=draft;syncDirty();
        $('source').textContent='配置来源：'+r.path;
      }
      message(reset?'已恢复继承全局':'工作流已保存');
      if(!reset)fallbackReminder.maybePrompt('workflow_saved');
      return true;
    }catch(e){
      message(e.message,true);
      if(scoped&&e.message==='项目设置已被其他窗口修改，请刷新后再保存'){
        $('flow').inert=true;
        try{
          const next=await reloadConflictedSettings(e.message,isDirty());
          if(next){
            projectOverride=next.projectOverride;
            loadSettings(next.pipeline,next.workflow,next.pipelineSource);
            render();void refreshFailover();
            message('项目设置已被其他窗口修改，已刷新为最新设置');
          }
        }catch(err){message('刷新项目设置失败：'+err.message,true)}
      }
      return false;
    }finally{saving=false;++settingsVersion;$('flow').inert=false;buttons.forEach(b=>{b.disabled=false})}
  }
  const save=()=>writeSettings(false);
  function loadSettings(pipeline,workflow,source){
    w=structuredClone(workflow);
    trustLevel=pipeline.trustLevel;rounds=pipeline.maxReviewRounds;
    editing=null;
    savedSnapshot=snapshot();
    $('source').textContent='配置来源：'+source;
  }
  function setSettings(next,isScoped,projectChanged=true){
    ++settingsVersion;
    scoped=isScoped;projectOverride=next.projectOverride??{};
    hookInfo=next.gitHookStatus??(projectChanged?{status:'not_installed'}:hookInfo);
    if(projectChanged){liveRun=null;designOverride=false;inspectingNodeId=null;onFallbackSelection?.(false);}
    loadSettings(next.pipeline,next.workflow,next.pipelineSource);
    $('failoverStatus').textContent='正在读取备用状态…';
    $('pauseHint').textContent='';$('warnings').replaceChildren();
    $('dry').replaceChildren(emptyState('正在读取流程彩排…'));
    render();void refreshFailover();
  }
  function render(){closeActiveModelPicker();paintConnectivity();paintPolicy();paintBanner();paintLanes();paintRail();paintEditor();syncDirty();preview()}
  $('source').textContent='配置来源：'+state.pipelineSource;$('goal').oninput=()=>preview();
  for(const sample of document.querySelectorAll('[data-goal]'))sample.onclick=()=>{$('goal').value=sample.dataset.goal;preview(0)};
  $('saveFlow').onclick=save;
  if($('saveFlowTop'))$('saveFlowTop').onclick=save;
  if($('refreshModelsBtn'))$('refreshModelsBtn').onclick=async()=>{
    void refreshFailover();
    const btn=$('refreshModelsBtn');btn.disabled=true;btn.textContent='正在刷新…';
    try{
      const res=await api('model_catalog',{refresh:true});
      if(res.modelCatalog){setCatalog(res.modelCatalog);onCatalog?.(catalog)}
      const issues=[];
      if(res.cliRefreshed===false)issues.push('Codex');
      if(['cached','fallback'].includes(res.modelCatalog?.gemini?.directory))issues.push('Antigravity');
      message(issues.length?'已刷新本地模型来源（'+issues.join('、')+' 实时列表暂不可达）':'模型目录已刷新');
    }catch(e){message(e.message,true)}
    finally{btn.disabled=false;btn.textContent='↻ 刷新模型';btn.dispatchEvent(new Event('models-refreshed'))}
  };
  $('refreshFailover').onclick=refreshFailover;
  render();void refreshFailover();return {preview,isDirty,hasLexDraft:()=>lexInFlight>0||pendingLexKeys.size>0||Object.values(lexDrafts).some(Boolean),save,isSaving:()=>saving,getSettingsVersion:()=>settingsVersion,restoreInheritance:()=>writeSettings(true),setSettings,setHookStatus,setAvailability,setCatalog,setHostInfo,setLexicon,getLexEpoch,setProbing,setLiveRun,tickLiveClock,getProbeOptions:()=>({...draftProbeOptions(w),agents:probeTargets()}),maybeRemindFallbacks:(reason,opts)=>fallbackReminder.maybePrompt(reason,opts),isFallbackReminderOpen:()=>fallbackReminder.isOpen()};
}
