// 备用模型场景化提醒：仅在启用岗位缺少备用模型时提示，并说明切换触发与安全规则。纯 DOM 文本节点渲染。

export const STORAGE_KEYS=Object.freeze({
  muted:'warp_fallback_reminder_muted',
  firstUseSeen:'warp_fallback_reminder_seen',
});

export const FALLBACK_GUIDE=Object.freeze([
  {
    title:'何时触发切换',
    detail:'主模型出现限流（429）、鉴权或额度不足（401/402/403）、上游故障（5xx / 过载 / 型号不可用）、网络超时、进程崩溃，或主模型正处于冷却期时。',
  },
  {
    title:'何时不会切换',
    detail:'用户主动取消、请求参数或上下文超限（400）、模型拒答、代码审查打回或测试失败，这类问题不会切模型。',
  },
  {
    title:'自动切 vs 先停下问你',
    detail:'仅「同代理、不升档、不提高思考程度、费用策略为自动降级、且原进程已停且无局部改动」时自动切换；跨代理、升档、主控接管、L1 模式及可写任务核对工作树都会先停下请你确认。',
  },
  {
    title:'冷却与恢复',
    detail:'故障主模型会按「冷却分钟」暂停派发，冷却结束或手动点击「恢复主模型」后会切回原主模型。',
  },
]);

const REASON_COPY=Object.freeze({
  first_use:{
    title:'建议为关键岗位添加备用模型',
    lead:'初次使用经纬工作台，检测到以下已启用岗位尚未配置备用模型：',
  },
  workflow_saved:{
    title:'工作流已保存 · 建议补充备用模型',
    lead:'刚保存的工作流中，以下已启用岗位尚未配置备用模型：',
  },
  long_run:{
    title:'长任务前建议配置备用模型',
    lead:'长任务运行周期较长，中途更容易遇到限流或上游波动；以下已启用岗位尚未配置备用模型：',
  },
  manual:{
    title:'备用模型切换说明',
    lead:'以下已启用岗位尚未配置备用模型，建议按需补充：',
  },
});

export function missingFallbackLanes(workflow){
  if(!workflow||typeof workflow!=='object')return [];
  const lanes=workflow.lanes??{};
  const steps=workflow.stepsEnabled??{};
  const delivery=workflow.delivery??{};
  const deliveryOn=workflow.deliveryEnabled??{};
  const extra=workflow.extraAdvisorMode??'off';
  const specs=[
    {key:'master',label:'主控岗位',ref:lanes.master,active:true},
    {key:'advisor1',label:extra==='parallel'?'协同顾问 A':'协同顾问',ref:lanes.advisor1,active:Boolean(steps.multiPropose||steps.design)},
    {key:'advisor2',label:extra==='audit'?'监督顾问':'协同顾问 B',ref:lanes.advisor2,active:(extra==='parallel'&&Boolean(steps.multiPropose))||(extra==='audit'&&Boolean(steps.auditPlan))},
    {key:'builder',label:'代码实现',ref:lanes.builder,active:steps.build!==false},
    {key:'review',label:'独立代码审查',ref:delivery.review,active:Boolean(deliveryOn.review)},
  ];
  const out=[];
  for(const item of specs){
    if(!item.active||!item.ref||item.ref.agent==='host')continue;
    const fallbacks=Array.isArray(item.ref.fallbacks)?item.ref.fallbacks:[];
    if(fallbacks.length===0){
      out.push({key:item.key,label:item.label,agent:item.ref.agent,model:item.ref.model??''});
    }
  }
  return out;
}

export function shouldPromptFallback({workflow,reason,muted=false,firstUseSeen=false,dismissedReasons=new Set()}={}){
  if(muted)return false;
  if(!['first_use','workflow_saved','long_run'].includes(reason))return false;
  if(reason==='first_use'&&firstUseSeen)return false;
  if(dismissedReasons?.has?.(reason))return false;
  return missingFallbackLanes(workflow).length>0;
}

function readFlag(key,storage,fallback){
  try{
    const store=storage??globalThis.localStorage;
    return store?.getItem?.(key)==='1';
  }catch{return fallback}
}

function writeFlag(key,value,storage){
  try{
    const store=storage??globalThis.localStorage;
    if(!store)return;
    if(value)store.setItem(key,'1');
    else store.removeItem(key);
  }catch{/* 内嵌宿主禁用存储时退化为当前会话有效 */}
}

export function createFallbackReminder({node,button,message,getWorkflow,focusLane,onMuteChange,storage}={}){
  let muted=readFlag(STORAGE_KEYS.muted,storage,false);
  let firstUseSeen=readFlag(STORAGE_KEYS.firstUseSeen,storage,false);
  const dismissedReasons=new Set();
  let dlg=null;

  function setMuted(next){
    muted=Boolean(next);
    writeFlag(STORAGE_KEYS.muted,muted,storage);
    onMuteChange?.(muted);
  }
  function markFirstUseSeen(){
    if(firstUseSeen)return;
    firstUseSeen=true;
    writeFlag(STORAGE_KEYS.firstUseSeen,true,storage);
  }
  function ensureDialog(){
    if(dlg)return dlg;
    dlg=node('dialog');
    dlg.id='fallbackReminderDialog';
    dlg.className='fb-reminder-dialog';
    dlg.setAttribute('aria-labelledby','fbReminderTitle');
    document.body.append(dlg);
    return dlg;
  }
  function isOpen(){return Boolean(dlg?.open)}
  function hasOtherOpenDialog(){
    const open=document.querySelector?.('dialog[open]');
    return Boolean(open&&open!==dlg);
  }

  function showDialog(reason,{manual=false,onContinue=null}={}){
    const workflow=getWorkflow?.();
    const missing=missingFallbackLanes(workflow);
    const copy=REASON_COPY[manual?'manual':reason]??REASON_COPY.manual;
    const dialog=ensureDialog();

    const title=node('h3',copy.title);
    title.id='fbReminderTitle';
    const lead=node('p',missing.length?copy.lead:'当前所有已启用的非宿主岗位均已配置备用模型。');

    const chips=node('div');
    chips.className='fb-missing';
    for(const lane of missing){
      const chip=node('span',`${lane.label}（${lane.agent}${lane.model?' / '+lane.model:''}）`);
      chip.className='fb-chip';
      chips.append(chip);
    }

    const guideTitle=node('h4','备用模型什么时候会触发切换？');
    const list=node('ul');
    list.className='fb-guide';
    for(const item of FALLBACK_GUIDE){
      const li=node('li');
      li.append(node('strong',item.title+'：'),document.createTextNode(item.detail));
      list.append(li);
    }

    const actions=node('div');
    actions.className='dlg-actions';
    const close=()=>dialog.close?.();

    if(manual){
      if(muted){
        const restore=button('恢复自动提醒',()=>{
          setMuted(false);
          dismissedReasons.clear();
          close();
          message?.('已恢复备用模型自动提醒');
        });
        restore.type='button';
        restore.className='ghost';
        actions.append(restore);
      }
      if(missing.length){
        const go=button('去配置',()=>{
          close();
          focusLane?.(missing[0].key);
        });
        go.type='button';
        go.className='primary';
        actions.append(go);
      }
      const ok=button('知道了',()=>close());
      ok.type='button';
      if(!missing.length)ok.className='primary';
      actions.append(ok);
      dialog.oncancel=e=>{e.preventDefault();close()};
    }else{
      const never=button('不再提醒',()=>{
        markFirstUseSeen();
        setMuted(true);
        close();
        message?.('已关闭备用模型自动提醒，可在「备用切换策略」旁随时查看说明或恢复');
        onContinue?.();
      });
      never.type='button';
      never.className='ghost';

      const later=button('暂不配置',()=>{
        if(reason==='first_use')markFirstUseSeen();
        dismissedReasons.add(reason);
        close();
        onContinue?.();
      });
      later.type='button';

      const go=button('去配置',()=>{
        if(reason==='first_use')markFirstUseSeen();
        close();
        focusLane?.(missing[0].key);
      });
      go.type='button';
      go.className='primary';

      actions.append(never,later,go);
      dialog.oncancel=e=>{
        e.preventDefault();
        if(reason==='first_use')markFirstUseSeen();
        dismissedReasons.add(reason);
        close();
      };
    }

    dialog.onclick=e=>{if(e.target===dialog){e.preventDefault();dialog.oncancel?.(e)}};
    dialog.replaceChildren(title,lead,...(missing.length?[chips]:[]),guideTitle,list,actions);
    if(typeof dialog.showModal==='function')dialog.showModal();
    else dialog.setAttribute('open','');
    actions.querySelector('.primary')?.focus?.();
    return true;
  }

  function maybePrompt(reason,{onContinue=null}={}){
    if(isOpen()||hasOtherOpenDialog())return false;
    const workflow=getWorkflow?.();
    if(!shouldPromptFallback({workflow,reason,muted,firstUseSeen,dismissedReasons}))return false;
    return showDialog(reason,{manual:false,onContinue});
  }

  function openGuide(){
    if(hasOtherOpenDialog())return false;
    return showDialog('manual',{manual:true});
  }

  return {
    maybePrompt,
    openGuide,
    isMuted:()=>muted,
    isOpen,
  };
}
