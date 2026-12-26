// 监控页桌面节点：显示原生 threadId 与会话定位信息，并在控制接口可用时提供打开 / 接管 / 交还。
// 只在后台回执到达后显示变更；不加定时器，状态仅在首次展开、操作完成或已有刷新时重新读取。
// 已规划到 Codex 桌面的节点即使尚未发送或丢失 threadId 也可接管 / 交还；打开、复制等需 threadId 的操作此时隐藏。

import {createReceiptView} from './desktop-receipt.js';
import {copyTextWithFallback} from './ui.js';
const MODE_TEXT={auto:'主控自动推进',manual:'你已接管此模块',attention:'需要你关注'};

function el(tag,cls,text){
  const e=document.createElement(tag);
  if(cls)e.className=cls;
  if(text!==undefined)e.textContent=String(text);
  return e;
}

// 仅按运行记录中的逐节点安排判断「已规划为桌面」，不按代理名称猜测。
export function plannedDesktop(run,step){
  if(step?.location==='desktop'||step?.placement?.location==='desktop')return true;
  const list=run?.execution?.placements;
  // 动态返工节点沿用父节点的桌面安排。
  const id=step?.dynamic?step.parentNodeId:step?.nodeId;
  return Boolean(id)&&Array.isArray(list)&&list.some(p=>p&&p.nodeId===id&&p.location==='desktop');
}

export function desktopRef(step,run){
  const b=step?.desktopBinding&&typeof step.desktopBinding==='object'?step.desktopBinding:{};
  const threadId=typeof b.threadId==='string'&&b.threadId?b.threadId:null;
  const jobId=typeof b.jobId==='string'&&b.jobId?b.jobId:null;
  const planned=plannedDesktop(run,step);
  if(!threadId&&!jobId&&!planned)return null;
  return {threadId,jobId,status:b.status?String(b.status):'',planned};
}

export function locatorText(run,step,ref){
  return [
    'Codex 桌面会话',
    run.execution?.desktopProjectId?`桌面项目 ID: ${run.execution.desktopProjectId}`:'',
    run.execution?.desktopReuse?.projectPath?`桌面目录: ${run.execution.desktopReuse.projectPath}`:'',
    step.desktopBinding?.turnId?`turnId: ${step.desktopBinding.turnId}`:'',
    step.desktopBinding?.promptVerified?'派活原文已核实':'派活原文待核实',
    `threadId: ${ref.threadId??'（尚未回执）'}`,
    ref.jobId?`jobId: ${ref.jobId}`:'',
    `runId: ${run.runId??''}`,
    `nodeId: ${step.nodeId??''}`,
    run.conversationId?`conversationId: ${run.conversationId}`:'',
    run.repoPath?`repoPath: ${run.repoPath}`:'',
  ].filter(Boolean).join('\n');
}

// 控制 version 只接受数字：整数原样使用，纯数字字符串解析为数字，其余视为无效。
export function toVersion(v){
  if(typeof v==='number')return Number.isInteger(v)?v:null;
  if(typeof v==='string'&&/^\d+$/.test(v.trim()))return Number(v.trim());
  return null;
}
// 后端版本冲突的原文提示（中文）也视为冲突：只重读状态，由用户按新版本重新确认，绝不自动重发。
const CONFLICT_TEXT=/接管状态已变化|请刷新后再试|会话已更新|请重新核对|请先核对新增会话内容/;
function isConflict(r,e){
  const code=[r?.code,r?.reason,r?.status,e?.code].map(x=>String(x??'')).join(' ');
  if(/version_conflict|conflict|stale/i.test(code))return true;
  const text=[r?.error,r?.message,r?.reason,e?.message].map(x=>String(x??'')).join(' ');
  if(CONFLICT_TEXT.test(text))return true;
  return Boolean(e&&/version|conflict|版本|冲突/i.test(String(e.message??'')));
}

export function createDesktopControl({api,can,message,onChanged}){
  const receipts=createReceiptView({api,can});
  let gen=0;
  const cache=new Map(),inflight=new Set(),acked=new Set();
  const key=(run,step)=>`${run.runId}\u0000${step.nodeId}`;
  // 模块 = 同一运行内的父节点及其动态返工节点（与 plannedDesktop 同规则：动态节点归属 parentNodeId）。
  // 接管 / 交还作用于整个模块：writing 防止同模块并发写，epoch 让写前发出的只读回执作废，modOf 用于找到同模块的其他节点。
  const modKey=(run,step)=>`${run.runId}\u0000${step?.dynamic&&step.parentNodeId!=null&&step.parentNodeId!==''?step.parentNodeId:step.nodeId}`;
  const writing=new Set(),epoch=new Map(),modOf=new Map();
  // 模块状态已变：同模块其他节点的缓存与旧确认作废，下次渲染重读；进行中的旧读取因 epoch 变化被丢弃后重读。
  function invalidateModule(mk,k){
    epoch.set(mk,(epoch.get(mk)??0)+1);
    for(const [nk,m] of modOf)if(m===mk&&nk!==k){cache.delete(nk);clearAcks(nk)}
  }
  // 目标项目只取运行记录自身的 run.repoPath，不回退到当前选择的项目。
  const baseArgs=(run,step)=>({conversationId:String(run.conversationId),runId:String(run.runId),nodeId:String(step.nodeId),repoPath:String(run.repoPath)});
  function normalize(r){
    if(!r||!['auto','manual','attention'].includes(r.mode))return null;
    const version=toVersion(r.version);
    return version===null?null:{...r,version,error:null};
  }
  const attention=cur=>cur?.mode==='attention'||cur?.status==='attention';
  // 需核对：attention，或后台真实返回 requiresAcknowledgement:true（manual 下也可能保留）。
  const needsAck=cur=>Boolean(cur&&!cur.error&&(attention(cur)||cur.requiresAcknowledgement===true));
  // 需核对但后台指定的最新核对会话不是本节点：本节点不提供核对与交还，只提示前往指定节点。
  const reviewTarget=cur=>typeof cur?.reviewThreadId==='string'&&cur.reviewThreadId?{threadId:cur.reviewThreadId,nodeId:cur.reviewNodeId!=null&&cur.reviewNodeId!==''?String(cur.reviewNodeId):null}:null;
  const reviewElsewhere=(cur,ref)=>{const t=needsAck(cur)?reviewTarget(cur):null;return t&&t.threadId!==ref?.threadId?t:null};
  const ackKeyOf=(k,cur)=>k+'\u0000'+(cur?.version??'');
  const clearAcks=k=>{for(const a of [...acked])if(a.startsWith(k+'\u0000'))acked.delete(a)};
  // verify：写结果待核实后的重读；读失败或状态无法识别时提示手动重读。
  const verifyFail='重读控制状态失败，接管 / 交还结果仍待核实：请点击「重新读取」手动重读，核实前不要重复操作。';
  async function loadStatus(run,step,repaint,verify=false){
    const k=key(run,step),g=gen,mk=modKey(run,step);
    if(inflight.has(k))return;
    modOf.set(k,mk);
    const ep=epoch.get(mk)??0;
    inflight.add(k);
    try{
      const r=await api('desktop_control',{...baseArgs(run,step),operation:'status'});
      if(g!==gen)return;
      // 读取期间同模块已接管 / 交还：此回执可能是旧状态，丢弃；finally 重绘时因无缓存而重读一次。
      if(ep!==(epoch.get(mk)??0)){cache.delete(k);clearAcks(k);return}
      const next=normalize(r);
      // 重新读取后只保留与最新版本对应的勾选，旧版本的核对一律作废。
      const keep=next&&acked.has(ackKeyOf(k,next));
      clearAcks(k);
      if(keep)acked.add(ackKeyOf(k,next));
      cache.set(k,next??{error:'控制接口返回了无法识别的状态（缺少有效模式或数字版本），未作任何变更。'});
      if(!next&&verify)message(verifyFail,true);
    }catch(e){if(g===gen&&ep===(epoch.get(mk)??0)){cache.set(k,{error:'读取控制状态失败：'+e.message});if(verify)message(verifyFail,true)}}
    finally{if(g===gen){inflight.delete(k);repaint()}}
  }
  // 版本冲突：丢弃旧状态并发起重新读取（结果未返回前不宣称已读取），让用户按最新状态核对后再操作。
  function reload(run,step,repaint,k){
    cache.delete(k);clearAcks(k);
    message('控制状态已被其他操作更新，本次操作未执行。请等待界面显示最新控制状态，按最新状态重新核对后再操作。',true);
    void loadStatus(run,step,repaint);
  }
  async function mutate(run,step,operation,repaint,seen){
    const k=key(run,step),cur=cache.get(k),g=gen,mk=modKey(run,step);
    if(inflight.has(k)||writing.has(mk)||!cur||typeof cur.version!=='number')return;
    // 按钮渲染后状态已被回读更新（重绘被按压暂缓时可能发生）：不按未展示的新版本写入，请用户按最新状态重新确认。
    if(seen!==undefined&&cur.version!==seen){message('控制状态刚刚更新，本次操作未执行。请按最新状态重新确认后再操作。',true);repaint();return}
    modOf.set(k,mk);
    const args={...baseArgs(run,step),operation,version:cur.version};
    // 只有 release 携带 acknowledged，且仅在当前版本需核对并已由用户勾选时。
    if(operation==='release'&&reviewElsewhere(cur,desktopRef(step,run))){message('需要核对的是其他节点的最新会话，请前往该节点核对后再交还主控。',true);return}
    if(operation==='release'&&needsAck(cur)){
      if(!acked.has(ackKeyOf(k,cur))){message('请先在 Codex 桌面核对新消息并勾选确认，再交还主控。',true);return}
      args.acknowledged=true;
    }
    receipts.reset();
    inflight.add(k);writing.add(mk);repaint();
    // unsure：接管 / 交还的回执无效、丢失或请求抛错，宿主可能已实际写入；不重试写入，只作废缓存与确认并重读。
    let retry=false,unsure=null;
    try{
      const r=await api('desktop_control',args);
      if(g!==gen)return;
      if(isConflict(r)){retry=true;return}
      const next=normalize(r);
      if(!next){
        if(operation==='open')message('控制接口未返回有效回执，界面保持原状态。',true);
        else unsure='控制接口未返回有效回执';
        return;
      }
      cache.set(k,next);
      if(operation==='open'){
        if(r.opened===true)message('Codex 桌面已确认打开原对话。');
        else message('未收到打开回执'+(r.reason?'：'+r.reason:'')+'。请在 Codex 桌面中按 threadId 手动查找。',true);
        return;
      }
      clearAcks(k);
      invalidateModule(mk,k);
      const want=operation==='takeover'?'manual':'auto';
      if(next.mode===want)message(operation==='takeover'?'已接管此模块。已发送给 Codex 的任务不会被自动中止。':'已交还主控。已发送的任务不会被自动中止。');
      else message(`后台回执为「${MODE_TEXT[next.mode]}」${r.reason?'：'+r.reason:''}，未按预期变更。`,true);
      onChanged?.();
    }catch(e){
      if(g!==gen)return;
      if(isConflict(null,e))retry=true;
      else if(operation==='open')message('操作失败：'+e.message+'。界面保持原状态。',true);
      else unsure='请求出错：'+e.message;
    }finally{
      if(g===gen){
        inflight.delete(k);writing.delete(mk);
        if(retry){invalidateModule(mk,k);reload(run,step,repaint,k)}
        else if(unsure){
          invalidateModule(mk,k);cache.delete(k);clearAcks(k);
          message(`${unsure}。宿主可能已实际${operation==='takeover'?'接管':'交还'}，结果待核实：未自动重试，正在重新读取控制状态，请按最新状态核对后再操作。`,true);
          void loadStatus(run,step,repaint,true);
          onChanged?.();
        }
        else repaint()
      }
    }
  }
  async function copy(text){
    return copyTextWithFallback(text,{api,message,title:'复制会话定位信息',okText:'已复制会话定位信息'});
  }
  // 在步骤条目下追加桌面会话信息与控制按钮；repaint 由调用方重绘当前列表。
  function render(li,run,step,repaint){
    const ref=desktopRef(step,run);
    if(!ref)return;
    const box=el('div','desk-ctl');
    const line=el('div','desk-ctl-id');
    line.append(el('small','','Codex 桌面会话 threadId'),el('code','',ref.threadId??(ref.jobId?'（尚未回执）':'（尚未发送或回执丢失）')));
    if(ref.status)line.append(el('small','',' · 回执 '+ref.status));
    box.append(line);
    const ops=el('div','desk-ctl-ops');
    if(ref.threadId){
      const loc=el('pre','desk-ctl-loc',locatorText(run,step,ref));
      const copyBtn=el('button','ghost','复制会话定位');
      copyBtn.type='button';copyBtn.onclick=()=>void copy(loc.textContent);
      ops.append(copyBtn);
      box.append(loc);
    }
    const finished=!['running','blocked'].includes(run.status);
    receipts.render(box,run,step,repaint);
    const note=text=>{if(ops.childElementCount)box.append(ops);box.append(el('small','desk-ctl-note',text));li.append(box)};
    if(!can('desktop_control'))return note(ref.threadId?'当前控制台未提供桌面接管接口：无法从这里打开、接管或交还，请在 Codex 桌面中按 threadId 查找。':'当前控制台未提供桌面接管接口，无法从这里接管或交还此节点。');
    // 已结束且没有 threadId：没有任何可用的控制项。
    if(finished&&!ref.threadId)return note('运行已结束，且没有 Codex 桌面会话回执，无可用操作。');
    if(!run.conversationId||!run.runId||!run.repoPath)return note('运行记录缺少宿主会话或目标项目，暂不能控制此节点。请在宿主中查证或稍后刷新。');
    // 同模块其他节点正在接管 / 交还时，本节点也视为忙碌：不发起读取、不允许重复提交。
    const k=key(run,step),cur=cache.get(k),busy=inflight.has(k)||writing.has(modKey(run,step));
    if(!cur&&!busy)void loadStatus(run,step,repaint);
    const state=el('small','desk-ctl-state');
    if(!cur)state.textContent='正在读取控制状态…';
    else if(cur.error)state.textContent=cur.error;
    else state.textContent=`控制状态：${MODE_TEXT[cur.mode]}${cur.reason?' · '+cur.reason:''}${busy?' · 等待后台回执…':''}`;
    const ready=cur&&!cur.error&&!busy;
    const add=(text,op,cls,show=true,extraDisabled=false)=>{
      if(!show)return null;
      const b=el('button',cls,text);b.type='button';b.disabled=!ready||extraDisabled;
      b.onclick=()=>void mutate(run,step,op,repaint,cur?.version);
      ops.append(b);
      return b;
    };
    if(ref.threadId)add('打开原对话','open','ghost');
    const elsewhere=!finished?reviewElsewhere(cur,ref):null;
    const attn=!cur?.error&&attention(cur),ack=!finished&&!elsewhere&&needsAck(cur),ackKey=ackKeyOf(k,cur);
    add('接管此模块','takeover','primary',!finished&&cur?.mode!=='manual');
    // 需要核对时（attention 或后台要求确认）：先核对新消息，勾选确认后才可交还。
    let ackBox=null;
    if(ack){
      ackBox=el('label','desk-ctl-ack');
      const cb=el('input');cb.type='checkbox';cb.checked=acked.has(ackKey);cb.disabled=!ready;
      cb.onchange=()=>{if(cb.checked)acked.add(ackKey);else acked.delete(ackKey);repaint()};
      ackBox.append(cb,document.createTextNode(' 我已在 Codex 桌面核对新消息'));
    }
    add(ack?'核对后交还主控':'交还主控','release','',!finished&&!elsewhere&&(cur?.mode==='manual'||attn),ack&&!acked.has(ackKey));
    if(cur?.error){
      const retry=el('button','ghost','重新读取');retry.type='button';retry.disabled=busy;
      retry.onclick=()=>{cache.delete(k);void loadStatus(run,step,repaint)};
      ops.append(retry);
    }
    box.append(state);
    if(elsewhere)box.append(el('small','desk-ctl-note warn',`需要核对的最新会话不在此节点：请前往节点 ${elsewhere.nodeId??'（未提供节点 ID）'}（会话 threadId ${elsewhere.threadId}）核对新消息并在那里交还主控。此处不提供核对与交还${ref.threadId?'，仍可打开原对话查看':'；此节点尚无 threadId，无法在此打开原对话'}。`));
    if(ack)box.append(el('small','desk-ctl-note warn',ref.threadId?'此节点有需要你关注的新消息：请先在 Codex 桌面打开原对话核对，再决定接管或交还主控。':'此节点有需要你关注的新消息，但尚无 threadId：请先在宿主或 Codex 桌面中核对，再决定接管或交还主控。'),ackBox);
    if(!ref.threadId&&!elsewhere)box.append(el('small','desk-ctl-note',finished?'运行已结束且未收到 Codex 桌面会话回执：此节点没有可打开或复制的原对话。':ref.jobId?'尚未收到 Codex 桌面会话回执：可先接管或交还；打开与复制需等待 threadId。':'此节点已规划在 Codex 桌面，但尚未发送或会话回执丢失：可先接管或交还；打开与复制需等待 threadId。'));
    box.append(ops,el('small','desk-ctl-note',finished?(ref.threadId?'运行已结束，仅保留查看原对话。':'运行已结束。'):'接管或交还只改变后续由谁推进；已发送给 Codex 的任务不会被自动中止。'));
    li.append(box);
  }
  // 已有刷新时清掉已落定的状态，下次渲染重新读取；项目切换时（hard）连同迟到回执一并丢弃。
  function reset(hard=false){
    if(hard){receipts.reset();gen++;cache.clear();inflight.clear();acked.clear();writing.clear();epoch.clear();modOf.clear();return}
    for(const k of [...cache.keys()])if(!inflight.has(k))cache.delete(k);
  }
  return {render,reset,clearReceipts:receipts.reset,syncReceipts:receipts.sync};
}
