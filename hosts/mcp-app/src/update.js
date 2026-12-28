import build from '../../../core/build.json' with {type:'json'};
import {copyTextWithFallback,fmtTime} from './ui.js';

const REPO='https://github.com/astatineat2/merid';
const LINKS=[
  ['发行说明（Releases）',REPO+'/releases'],
  ['使用文档（README）',REPO+'/blob/main/README.md'],
  ['排障指南',REPO+'/blob/main/docs/TROUBLESHOOTING.md'],
  ['安全说明',REPO+'/blob/main/SECURITY.md'],
  ['问题反馈（Issues）',REPO+'/issues'],
];
const KIND_LABEL={
  'public-ready':'公开版（Git 仓库就绪）',
  'public-blocked':'公开版（存在阻塞项）',
  zip:'公开版（ZIP 压缩包）',
  fork:'公开版（非官方 Fork 源）',
  managed:'受管发布版（本地独立发布流）',
};
const BLOCKER_TEXT={
  shallow:'当前为浅克隆，请先在安装目录运行：git fetch --unshallow --tags origin',
  dirty:'存在未提交的已跟踪修改，请先自行提交或备份（切勿使用 git reset --hard 或 git clean）',
  branch:'当前不在 main 分支或正式版本标签，请先保存当前工作再执行：git switch main',
  origin_unverified:'无法核实官方 Git 远端来源，请确认已安装 Git 且 origin 指向官方 Merid 仓库',
  git_unavailable:'未能执行本机 Git 检查，请确认 Git 已安装且在 PATH 中可用',
};
const ERROR_TEXT={
  git_missing:'未检测到本机 Git，请先安装 Git 或检查 PATH',
  timeout:'连接 GitHub 超时，请检查网络或代理（HTTPS_PROXY）后重试',
  network:'无法连接 GitHub，请检查网络或代理（HTTPS_PROXY）后重试',
  invalid_output:'远端返回的版本标签格式无法识别，请稍后重试',
  busy:'另一项查新正在进行中，请稍候重试',
};

export function badgeState({drifted=false,status=null}={}){
  if(drifted)return {tone:'drift',label:'帮助与更新，本地文件或运行版本发生变化'};
  const latest=status?.remote?.latest;
  if(status?.local?.kind!=='managed'&&status?.relation==='newer'&&latest?.version&&status?.policy?.skippedVersion!==latest.version){
    return {tone:'update',label:`帮助与更新，发现新版本 ${latest.tag}`};
  }
  return {tone:'none',label:'帮助与更新'};
}

export function workloadSummary(workload){
  if(workload?.state==='clear'){
    return {tone:'clear',title:'未检测到经纬管理的运行中任务',
      detail:'更新前仍请自行确认其他终端或宿主中没有正在运行的外部长任务，更新期间不要启动新任务。'};
  }
  if(workload?.state==='active'){
    const parts=[];
    if(workload.jobCount>0)parts.push(`${workload.jobCount} 个任务`);
    if(workload.workflowCount>0)parts.push(`${workload.workflowCount} 个编排`);
    const summary=parts.length?parts.join('、'):`${workload.activeCount} 项活动`;
    return {tone:'active',title:`检测到 ${summary}正在运行，请先中断再更新`,
      detail:'更新或重启宿主可能导致长任务失败、结果丢失或状态不一致。请先保存需要的结果，再到监控中心停止并等待任务结束。'};
  }
  return {tone:'unknown',title:'暂时无法确认是否有长任务正在运行',
    detail:'请手动检查各宿主和终端，确认没有正在执行的长任务后再更新。'};
}

export function maskPreviewPrompt(prompt,installPath,pathDisplay){
  if(typeof prompt!=='string')return '';
  if(!installPath)return prompt;
  const safe=typeof pathDisplay==='string'&&pathDisplay?pathDisplay:'…';
  const jsonInner=JSON.stringify(installPath).slice(1,-1);
  const safeJsonInner=JSON.stringify(safe).slice(1,-1);
  const slash=installPath.replaceAll('\\','/');
  const safeSlash=safe.replaceAll('\\','/');
  return prompt
    .replaceAll(jsonInner,()=>safeJsonInner)
    .replaceAll(installPath,()=>safe)
    .replaceAll(slash,()=>safeSlash);
}

const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e};

export function mountUpdate({$,api,can,message,HELP,openTab,isBusyModal}){
  const btn=$('updateBtn'),dot=$('updateDot'),dialog=$('updateDialog');
  let drifted=false,status=null,guide=null,tab='update',pathTab='ai',acked=false,lastActiveCount=0,lastWorkloadState='';
  let started=false,autoRunning=false,autoTimer=null,pollTimer=null,checkTimer=null,lastStatusAt=0,lastAlertTone='',paused=false;
  let checkSeq=0,checkSource='auto',statusSeq=0,guideSeq=0,guideWanted=false,loadingGuide=false,busyAction=false,lastFocus=null;
  let dialogFresh=false,claimedVersion=null,lastRenderSig='',previewOpen=false;

  const hasApi=()=>can('update_status');
  const isEditing=()=>Boolean(document.activeElement?.matches?.('input,select,textarea,[contenteditable]:not([contenteditable="false"])'));
  const isPanelVisible=()=>{
    if(document.hidden)return false;
    if(typeof btn.getBoundingClientRect==='function'){
      const rect=btn.getBoundingClientRect();
      if(rect.width===0&&rect.height===0)return false;
    }
    if(typeof getComputedStyle==='function'&&getComputedStyle(btn).visibility==='hidden')return false;
    return true;
  };
  const canPromptNow=()=>!paused&&!dialog.open&&isPanelVisible()&&document.hasFocus()&&!isBusyModal?.()&&!isEditing();

  function syncBadge(){
    const b=badgeState({drifted,status});
    btn.setAttribute('aria-label',b.label);
    btn.title=b.label;
    dot.hidden=b.tone==='none';
    dot.dataset.tone=b.tone;
  }

  function stopAutoTimer(){clearTimeout(autoTimer);autoTimer=null}
  function stopDialogPoll(){clearTimeout(pollTimer);pollTimer=null}
  function stopCheckPoll(){clearTimeout(checkTimer);checkTimer=null}
  function stopAllTimers(){stopAutoTimer();stopDialogPoll();stopCheckPoll()}

  function applyStatus(next){
    if(!next)return;
    const nextCount=next.workload?.activeCount??0;
    const nextState=next.workload?.state??'unknown';
    if(nextCount>lastActiveCount||nextState!==lastWorkloadState)acked=false;
    lastActiveCount=nextCount;
    lastWorkloadState=nextState;
    status=next;
    syncBadge();
  }

  function effectiveWorkload(){
    if(!dialogFresh)return {state:'unknown',activeCount:0};
    return status?.workload??{state:'unknown',activeCount:0};
  }

  function scheduleDialogPoll(){
    stopDialogPoll();
    if(paused||document.hidden||!dialog.open||!hasApi())return;
    pollTimer=setTimeout(async()=>{
      pollTimer=null;
      if(paused||document.hidden||!dialog.open||!hasApi())return;
      if(isPanelVisible()){try{await refreshStatus({loadGuide:false})}catch{}}
      else if(dialogFresh){dialogFresh=false;acked=false;render()}
      scheduleDialogPoll();
    },5000);
  }

  async function loadGuideNow(){
    const req=++guideSeq;
    loadingGuide=true;
    if(dialog.open)render();
    try{
      const g=await api('update_guide',{});
      if(req===guideSeq)guide=g;
    }catch{
      if(req===guideSeq)guide={available:false,reason:'error',message:'未能加载更新指引，请稍后重试。'};
    }finally{
      if(req===guideSeq){loadingGuide=false;if(dialog.open)render()}
    }
  }

  async function refreshStatus({loadGuide=false}={}){
    if(!hasApi())return null;
    if(loadGuide)guideWanted=true;
    const req=++statusSeq;
    try{
      const next=await api('update_status',{});
      if(req!==statusSeq)return status;
      lastStatusAt=Date.now();
      if(dialog.open){
        if(!dialogFresh)acked=false;
        dialogFresh=true;
      }
      applyStatus(next);
      if(next?.local?.kind==='managed'){
        guideWanted=false;guideSeq++;loadingGuide=false;
        guide={available:false,reason:'managed'};
      }else if(guideWanted&&can('update_guide')){
        guideWanted=false;
        void loadGuideNow();
      }
      if(dialog.open)render();
      return next;
    }catch(err){
      if(req===statusSeq){
        if(status)applyStatus({...status,workload:{state:'unknown',activeCount:0}});
        else{acked=false;lastWorkloadState='unknown'}
        if(dialog.open){dialogFresh=false;render()}
      }
      throw err;
    }
  }

  function pollUntilChecked(seq,source,attempts=0,errors=0){
    if(paused||seq!==checkSeq||attempts>=20||!hasApi())return;
    if(source==='manual'&&!dialog.open)return;
    if(document.hidden)return;
    stopCheckPoll();
    checkTimer=setTimeout(async()=>{
      checkTimer=null;
      if(paused||seq!==checkSeq||document.hidden)return;
      if(source==='manual'&&!dialog.open)return;
      try{
        const s=await refreshStatus({loadGuide:false});
        if(paused||seq!==checkSeq)return;
        if(s?.checking){pollUntilChecked(seq,source,attempts+1,0);return}
        if(dialog.open&&s?.local?.kind!=='managed'&&can('update_guide'))void loadGuideNow();
        if(source==='auto'&&!dialog.open&&s?.policy?.shouldAutoPrompt)await maybeAutoPrompt(s);
      }catch{
        if(errors<2)pollUntilChecked(seq,source,attempts+1,errors+1);
      }
    },800);
  }

  async function maybeAutoPrompt(s){
    if(paused||dialog.open||!hasApi()||!can('update_preferences'))return;
    const version=s?.remote?.latest?.version;
    if(!version)return;
    const eligible=Boolean(s?.policy?.shouldAutoPrompt&&s.policy.skippedVersion!==version);
    if(!eligible&&claimedVersion!==version)return;
    if(!canPromptNow()){
      stopAutoTimer();
      autoTimer=setTimeout(()=>void maybeAutoPrompt(status),4000);
      return;
    }
    if(claimedVersion===version){
      if(s?.policy?.skippedVersion===version||s?.relation!=='newer'){claimedVersion=null;return}
      claimedVersion=null;
      await openDialog({focusTitle:true,initialTab:'update'});
      return;
    }
    try{
      const claim=await api('update_preferences',{policy:{operation:'claim_prompt',version}});
      if(claim?.granted!==true)return;
      if(!canPromptNow()){
        claimedVersion=version;
        stopAutoTimer();
        autoTimer=setTimeout(()=>void maybeAutoPrompt(status),4000);
        return;
      }
      await openDialog({focusTitle:true,initialTab:'update'});
    }catch{}
  }

  async function runAutoCycle(){
    if(paused||autoRunning||!hasApi()||!isPanelVisible())return;
    stopAutoTimer();
    autoRunning=true;
    try{
      const s=await refreshStatus({loadGuide:false});
      if(!s||paused)return;
      if(s.policy?.shouldAutoCheck&&can('update_check')){
        const r=await api('update_check',{mode:'auto'});
        if(r?.status){applyStatus(r.status);if(dialog.open)render()}
        if(r?.state==='checking'){checkSource='auto';pollUntilChecked(++checkSeq,'auto',0,0);return}
      }
      if(s.policy?.shouldAutoPrompt)await maybeAutoPrompt(s);
    }catch{}
    finally{autoRunning=false}
  }

  async function runManualCheck(){
    if(busyAction||!can('update_check'))return;
    busyAction=true;render(true);
    try{
      const r=await api('update_check',{mode:'manual'});
      if(r?.status)applyStatus(r.status);
      if(r?.state==='checking'){
        message('正在检查 GitHub 最新版本…');
        checkSource='manual';
        pollUntilChecked(++checkSeq,'manual',0,0);
      }else if(r?.state==='cooldown'){
        message('检查过于频繁，请 30 秒后再试',true);
      }else if(r?.state==='disabled'){
        message('当前安装或环境已禁用远端查新',true);
      }else if(r?.state==='busy'){
        message('已有查新正在进行中');
        checkSource='manual';
        pollUntilChecked(++checkSeq,'manual',0,0);
      }else{
        await refreshStatus({loadGuide:true});
      }
    }catch(e){message(e.message,true)}
    finally{busyAction=false;if(dialog.open)render(true)}
  }

  async function savePref(policy,okMsg){
    if(busyAction||!can('update_preferences'))return false;
    busyAction=true;render(true);
    let ok=false;
    try{
      const r=await api('update_preferences',{policy});
      if(r?.ok===false){message('偏好更新未生效：'+(r.errorCode||'请稍后重试'),true)}
      else{
        ok=true;
        if(policy.operation==='skip'||policy.operation==='snooze')claimedVersion=null;
        if(okMsg)message(okMsg);
        await refreshStatus({loadGuide:true});
      }
    }catch(e){message(e.message,true)}
    finally{busyAction=false;if(dialog.open)render(true)}
    return ok;
  }

  function renderBanner(){
    const w=workloadSummary(effectiveWorkload());
    const box=el('div','upd-banner '+w.tone);
    if(w.tone==='active'&&lastAlertTone!=='active')box.setAttribute('role','alert');
    lastAlertTone=w.tone;
    const head=el('div','upd-banner-head');
    head.append(el('strong',null,w.title));
    if(w.tone==='active'&&openTab){
      const go=el('button','ghost','前往监控中心');
      go.type='button';go.dataset.updKey='go-board';
      go.onclick=()=>{closeDialog();openTab('board')};
      head.append(go);
    }else if(w.tone==='unknown'&&hasApi()){
      const re=el('button','ghost','重新检测');
      re.type='button';re.dataset.updKey='recheck-workload';
      re.onclick=()=>void refreshStatus({loadGuide:false}).catch(()=>{});
      head.append(re);
    }
    box.append(head,el('p',null,w.detail));
    return box;
  }

  function renderLocalCard(){
    const card=el('section','upd-card');
    const ver=status?.local?.version||build.version;
    const kind=KIND_LABEL[status?.local?.kind]||'公开版';
    const pathText=status?.local?.pathDisplay||'…';
    card.append(el('h4',null,'本机运行状态'));
    const meta=el('div','upd-meta');
    meta.append(
      el('span',null,`磁盘版本：v${ver}`),
      el('span',null,`当前面板：${build.version}`),
      el('span',null,`安装形态：${kind}`),
      el('span',null,`目录：${pathText}`)
    );
    card.append(meta);
    if(drifted){
      card.append(el('p','upd-drift','本地文件或运行版本发生变化：请完全重启对应宿主以加载最新代码，无需重复执行更新命令。'));
    }
    return card;
  }

  function renderRemoteCard(){
    const card=el('section','upd-card');
    card.append(el('h4',null,'远端版本检查'));
    if(!hasApi()){
      card.append(el('p','muted','当前窗口（受限回执 / 预览模式或旧后端）不支持远端查新。'));
      return card;
    }
    if(status?.local?.kind==='managed'){
      card.append(el('p','muted','此安装由本机受管发布流程管理，默认不联网查新，也不与 GitHub 公开版版本号比较。请使用受管发布流更新。'));
      return card;
    }
    const row=el('div','upd-remote-row');
    const info=el('div','upd-remote-info');
    const latest=status?.remote?.latest;
    const rel=status?.relation;
    let headline='尚未检查远端版本';
    if(status?.checking)headline='正在检查 GitHub 最新版本…';
    else if(status?.remote?.state==='error')headline='上次检查未成功：'+(ERROR_TEXT[status.remote.errorCode]||'请稍后重试');
    else if(rel==='newer'&&latest)headline=`发现新版本 ${latest.tag}（当前 v${status.local.version}）`;
    else if(rel==='current'&&latest)headline=`当前已是最新版本（${latest.tag}）`;
    else if(rel==='ahead'&&latest)headline=`当前磁盘版本（v${status.local.version}）高于远端 ${latest.tag}`;
    info.append(el('strong',null,headline));
    const sub=[];
    if(status?.remote?.checkedAt)sub.push('上次成功检查：'+fmtTime(status.remote.checkedAt));
    if(status?.policy?.skippedVersion)sub.push('已跳过 v'+status.policy.skippedVersion);
    if(status?.policy?.disabledBy==='environment')sub.push('已被环境变量 MERID_DISABLE_UPDATE_CHECK=1 禁用');
    else if(status?.policy?.disabledBy==='invalid_preferences')sub.push('偏好文件损坏，已安全停用自动查新');
    info.append(el('small',null,sub.join(' · ')||'来源：github.com/astatineat2/merid'));

    const checkBtn=el('button',null,status?.checking?'检查中…':'立即检查');
    checkBtn.type='button';checkBtn.dataset.updKey='manual-check';
    checkBtn.disabled=busyAction||status?.checking||!can('update_check')||status?.policy?.disabledBy==='environment';
    checkBtn.onclick=()=>void runManualCheck();
    row.append(info,checkBtn);
    card.append(row);

    card.append(el('p','upd-privacy','默认每日自动只读查新 GitHub（首次打开即检查，失败按 1/6/24 小时退避），不上传任务、配置或凭据。可随时关闭，或设 MERID_DISABLE_UPDATE_CHECK=1。'));

    const ctrls=el('div','upd-pref-row');
    const toggle=el('label','toggle');
    const cb=document.createElement('input');
    cb.type='checkbox';cb.dataset.updKey='auto-check-toggle';
    cb.checked=Boolean(status?.policy?.autoCheck);
    cb.disabled=busyAction||!can('update_preferences')||status?.policy?.disabledBy==='environment';
    cb.onchange=()=>void savePref({operation:'set_auto_check',enabled:cb.checked},cb.checked?'已开启启动自动查新':'已关闭启动自动查新');
    toggle.append(cb,el('span',null,'启动时自动检查新版本'));
    ctrls.append(toggle);

    if(status?.policy?.skippedVersion&&can('update_preferences')){
      const clr=el('button','ghost','取消跳过');
      clr.type='button';clr.dataset.updKey='clear-skip';clr.disabled=busyAction;
      clr.onclick=()=>void savePref({operation:'clear_skip'},'已恢复该版本提醒');
      ctrls.append(clr);
    }
    if(rel==='newer'&&latest?.version&&can('update_preferences')){
      const snooze=el('button','ghost','24 小时后提醒');
      snooze.type='button';snooze.dataset.updKey='snooze';snooze.disabled=busyAction;
      snooze.onclick=async()=>{if(await savePref({operation:'snooze',version:latest.version},'已设为 24 小时后再次提醒'))closeDialog()};
      const skip=el('button','ghost','跳过此版本');
      skip.type='button';skip.dataset.updKey='skip';skip.disabled=busyAction;
      skip.onclick=async()=>{if(await savePref({operation:'skip',version:latest.version},`已跳过 ${latest.tag}`))closeDialog()};
      ctrls.append(snooze,skip);
    }
    card.append(ctrls);
    return card;
  }

  function renderPaths(){
    if(!hasApi()||status?.local?.kind==='managed')return null;
    const card=el('section','upd-card');
    card.append(el('h4',null,'选择更新方式（先中断长任务）'));

    if(status?.local?.kind==='public-blocked'&&Array.isArray(status.local.blockers)&&status.local.blockers.length){
      const blk=el('div','upd-blockers');
      blk.append(el('strong',null,'当前仓库存在更新阻塞项，请先处理后再更新：'));
      const ul=el('ul');
      for(const b of status.local.blockers)ul.append(el('li',null,BLOCKER_TEXT[b]||b));
      blk.append(ul);
      card.append(blk);
    }

    if(loadingGuide){
      card.append(el('p','muted','正在加载更新指引…'));
      return card;
    }
    if(!guide){
      card.append(el('p','muted','尚未加载更新指引，请稍候或点击「重新检测」。'));
      return card;
    }
    if(guide.available!==true){
      card.append(el('p','muted',guide.message||'当前安装不支持原地更新，请参考官方 README 重新克隆并迁移配置。'));
      return card;
    }

    const seg=el('div','seg');
    seg.setAttribute('role','group');
    const bAi=el('button',null,'路径 A：交给 AI 更新');
    const bMan=el('button',null,'路径 B：手动命令更新');
    bAi.type='button';bMan.type='button';
    bAi.dataset.updKey='path-ai';bMan.dataset.updKey='path-manual';
    bAi.setAttribute('aria-pressed',String(pathTab==='ai'));
    bMan.setAttribute('aria-pressed',String(pathTab==='manual'));
    bAi.onclick=()=>{pathTab='ai';render(true)};
    bMan.onclick=()=>{pathTab='manual';render(true)};
    seg.append(bAi,bMan);
    card.append(seg);

    if(pathTab==='ai'){
      const body=el('div','upd-path');
      body.append(el('p','muted','适合希望 AI 助手代为核查与执行更新的用户（提示词含本机安装目录，不含凭据或任务内容）：'));
      const ol=el('ol','upd-steps');
      for(const step of [
        '停止正在运行的长任务，并保存需要的结果。',
        '点击下方「复制 AI 更新提示词」。',
        '粘贴给能访问本机终端的 AI 助手（Claude Code / Codex / Antigravity / DSH；纯网页聊天无法操作本机）。',
        'AI 会先核查长任务并执行只读检查，等你明确回复“确认更新”后才运行交互更新（若处于非交互终端，会安全停下转交你手动运行）。',
        '磁盘更新完成后，完全退出并重启对应宿主，再回到此处核验版本号。',
      ])ol.append(el('li',null,step));
      body.append(ol);

      const copyAi=el('button','primary','复制 AI 更新提示词');
      copyAi.type='button';copyAi.dataset.updKey='copy-ai';
      copyAi.onclick=()=>{
        void copyTextWithFallback(guide.aiPrompt,{api,message,title:'复制 AI 更新提示词',okText:'已复制更新提示词，粘贴给能访问本机终端的 AI 助手即可'});
      };
      body.append(copyAi);

      const det=el('details');
      det.open=previewOpen;
      det.ontoggle=()=>{previewOpen=det.open};
      det.append(el('summary',null,'预览完整提示词（路径已脱敏）'),el('pre',null,maskPreviewPrompt(guide.aiPrompt,guide.installPath,status?.local?.pathDisplay)));
      body.append(det);
      card.append(body);
    }else{
      const body=el('div','upd-path');
      body.append(el('p','muted','适合熟悉终端、希望逐步自己核对执行的用户（下方路径已脱敏，点击复制时自动填入完整路径）：'));
      const ol=el('ol','upd-steps');
      for(const step of [
        '第 1 步（中断长任务）：保存结果，停止所有长任务并等待状态变为已结束，更新期间勿启动新任务。',
        '第 2 步（打开系统终端并只读查新）：复制并运行下方「检查命令」，确认目标版本且无阻塞。',
        '第 3 步（确认后执行更新）：单独复制并运行下方「更新命令」，按提示输入 y 确认，切勿中途关闭窗口。',
        '第 4 步（重启宿主）：完全退出并重开 Antigravity / Codex / Claude / DSH（独立 Web 控制台请重启进程，仅刷新网页不会加载新代码）。',
        '第 5 步（核验与回滚）：回到「帮助与更新」确认版本一致。若更新后校验失败，终端会提供回滚方案；升级前配置备份位于 <stateHome>/update-backups/（含本地配置，切勿外发）。',
      ])ol.append(el('li',null,step));
      body.append(ol);

      const needAck=effectiveWorkload().state!=='clear';
      if(needAck){
        const ackWrap=el('label','toggle upd-ack');
        const ackCb=document.createElement('input');
        ackCb.type='checkbox';ackCb.checked=acked;ackCb.dataset.updKey='ack-tasks';
        ackCb.onchange=()=>{acked=ackCb.checked;render(true)};
        ackWrap.append(ackCb,el('span',null,'我已停止所有长任务，或确认允许中断'));
        body.append(ackWrap);
      }

      const cmdBlock=(title,cmd,btnLabel,key,disabled=false)=>{
        const wrap=el('div','upd-cmd');
        const top=el('div','upd-cmd-head');
        top.append(el('strong',null,title));
        const cp=el('button',disabled?'':'primary',btnLabel);
        cp.type='button';cp.disabled=disabled;cp.dataset.updKey=key;
        cp.onclick=()=>{
          void copyTextWithFallback(cmd,{api,message,title:btnLabel,okText:`已复制${title}`});
          void refreshStatus({loadGuide:false}).catch(()=>{});
        };
        top.append(cp);
        wrap.append(top,el('pre',null,maskPreviewPrompt(cmd,guide.installPath,status?.local?.pathDisplay)));
        return wrap;
      };

      body.append(
        cmdBlock('检查命令（只读）',guide.checkCommand,'复制检查命令','copy-check',false),
        cmdBlock('更新命令（交互确认）',guide.updateCommand,'复制更新命令','copy-update',needAck&&!acked)
      );

      const pathRow=el('div','upd-pref-row');
      const cpPath=el('button','ghost','复制完整安装路径');
      cpPath.type='button';cpPath.dataset.updKey='copy-path';
      cpPath.onclick=()=>void copyTextWithFallback(guide.installPath,{api,message,title:'复制完整安装路径',okText:'已复制完整安装路径'});
      pathRow.append(cpPath);
      body.append(pathRow);
      card.append(body);
    }
    return card;
  }

  function renderLinks(){
    const card=el('section','upd-card');
    card.append(el('h4',null,'官方文档与反馈（点击复制链接）'));
    const bar=el('div','chips');
    for(const [label,url] of LINKS){
      const b=el('button','ghost',label);
      b.type='button';b.title=url;b.dataset.updKey='link-'+label;
      b.onclick=()=>void copyTextWithFallback(url,{api,message,title:'复制链接',okText:`已复制：${url}`});
      bar.append(b);
    }
    card.append(bar);
    return card;
  }

  function renderHelpTab(){
    const wrap=el('div','upd-help-list');
    wrap.append(el('p','muted','以下为工作台各模块的快速说明，点击条目展开查看：'));
    for(const item of Object.values(HELP||{})){
      const det=el('details');
      det.append(el('summary',null,item.title),el('p',null,item.intro));
      const ul=el('ul');
      for(const line of item.bullets||[])ul.append(el('li',null,line));
      det.append(ul);
      wrap.append(det);
    }
    wrap.append(renderLinks());
    return wrap;
  }

  function renderSignature(){
    return JSON.stringify([tab,pathTab,drifted,acked,dialogFresh,loadingGuide,busyAction,status?.checking,
      status?.local,status?.remote,status?.relation,status?.policy,effectiveWorkload(),guide?.available,guide?.reason]);
  }

  function render(force=false){
    const sig=renderSignature();
    if(!force&&sig===lastRenderSig)return;
    lastRenderSig=sig;
    const prevKey=dialog.contains(document.activeElement)?document.activeElement?.dataset?.updKey||document.activeElement?.id:null;
    const prevScroll=dialog.scrollTop;

    const head=el('div','upd-head');
    const title=el('h3',null,'帮助与更新');
    title.id='updateDialogTitle';title.tabIndex=-1;
    const close=el('button','ghost','×');
    close.type='button';close.dataset.updKey='close';close.setAttribute('aria-label','关闭');
    close.onclick=closeDialog;
    head.append(title,close);

    const tabs=el('div','seg');
    const tUpd=el('button',null,'版本更新');
    const tHelp=el('button',null,'使用帮助');
    tUpd.type='button';tHelp.type='button';
    tUpd.dataset.updKey='tab-update';tHelp.dataset.updKey='tab-help';
    tUpd.setAttribute('aria-pressed',String(tab==='update'));
    tHelp.setAttribute('aria-pressed',String(tab==='help'));
    tUpd.onclick=()=>{tab='update';render(true)};
    tHelp.onclick=()=>{tab='help';render(true)};
    tabs.append(tUpd,tHelp);

    const content=el('div','upd-body');
    if(tab==='update'){
      content.append(renderBanner(),renderLocalCard(),renderRemoteCard());
      const paths=renderPaths();
      if(paths)content.append(paths);
      content.append(renderLinks());
    }else{
      content.append(renderHelpTab());
    }
    dialog.replaceChildren(head,tabs,content);
    dialog.scrollTop=prevScroll;
    if(prevKey){
      const target=prevKey==='updateDialogTitle'?dialog.querySelector('#updateDialogTitle'):dialog.querySelector(`[data-upd-key="${CSS.escape(prevKey)}"]`);
      target?.focus({preventScroll:true});
    }
  }

  async function openDialog({focusTitle=false,initialTab='update'}={}){
    lastFocus=document.activeElement;
    claimedVersion=null;
    tab=initialTab;acked=false;dialogFresh=false;lastRenderSig='';
    render(true);
    if(!dialog.open){
      if(typeof dialog.showModal==='function')dialog.showModal();
      else dialog.setAttribute('open','');
    }
    if(focusTitle)dialog.querySelector('#updateDialogTitle')?.focus();
    scheduleDialogPoll();
    if(hasApi()){
      try{await refreshStatus({loadGuide:true})}catch{}
    }
  }

  function closeDialog(){
    stopDialogPoll();
    if(checkSource==='manual'){checkSeq++;stopCheckPoll()}
    if(dialog.open){
      if(typeof dialog.close==='function')dialog.close();
      else dialog.removeAttribute('open');
    }
    if(lastFocus&&typeof lastFocus.focus==='function'&&document.contains(lastFocus))lastFocus.focus();
  }

  btn.onclick=()=>void openDialog({focusTitle:true,initialTab:'update'});
  dialog.onclick=e=>{if(e.target===dialog)closeDialog()};
  dialog.onclose=()=>{
    stopDialogPoll();
    if(checkSource==='manual'){checkSeq++;stopCheckPoll()}
  };
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden){
      stopAllTimers();
      if(dialog.open){dialogFresh=false;acked=false;render()}
      return;
    }
    if(dialog.open){void refreshStatus({loadGuide:false}).catch(()=>{});scheduleDialogPoll()}
    else if(claimedVersion){void maybeAutoPrompt(status)}
    else if(started&&hasApi()&&Date.now()-lastStatusAt>3600000){void runAutoCycle()}
  });
  window.addEventListener('pagehide',e=>{paused=true;stopAllTimers();if(!e.persisted)claimedVersion=null});
  window.addEventListener('pageshow',e=>{
    if(e.persisted){paused=false;if(dialog.open)scheduleDialogPoll()}
  });

  syncBadge();
  return {
    ready(){
      if(started||paused)return;
      started=true;
      syncBadge();
      if(!hasApi())return;
      stopAutoTimer();
      autoTimer=setTimeout(()=>{if(isPanelVisible())void runAutoCycle()},3000);
    },
    setDrifted(value){
      const next=Boolean(value);
      if(next===drifted)return;
      drifted=next;syncBadge();if(dialog.open)render();
    },
    open:openDialog,
    close:closeDialog,
  };
}
