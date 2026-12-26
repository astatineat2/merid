// 用量页「项目模型表现」折叠模块：仅聚合结果、仅 textContent。必须显式绑定项目；全局视图不读取。
// 未核实不算通过，缺测显示「未记录」而非 0；项目切换立即清空并丢弃迟到响应。
import {fmtTime,fmtDuration,emptyState} from './ui.js';

const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=String(text);return e};
const kv=(k,v)=>{const d=el('div','md-kv');d.append(el('span','md-k',k),el('span',null,v));return d};
const DIFF={easy:'简单',medium:'中等',hard:'困难'};
const CH={codex_desktop:'Codex 桌面',codex:'Codex',claude:'Claude',dsh:'DSH',gemini:'Antigravity'};
// 任务类型即工作流节点 ID；常见枚举显示中文并保留原 ID，便于对照日志。未知值原样显示。
const TASK={intake:'理解需求',masterPlan:'主控方案',adv1Plan:'顾问方案',adv2Plan:'顾问 B 方案',synth1:'方案合成',
  auditNode:'方案监督审查',revisePlan:'修订方案',gate:'拍板',design:'设计稿',designRev:'设计评审',spec:'接口与验收',
  backend:'开发实现',verify:'主控核验','delivery:pr':'开合并请求','delivery:review':'独立代码审查','delivery:check':'自动检查',
  'delivery:merge':'合并','delivery:release':'发布','delivery:prodCheck':'核实线上'};
const taskName=t=>t==null?'未记录任务':TASK[t]?`${TASK[t]}（${t}）`:String(t);
const n=v=>Number.isSafeInteger(v)&&v>=0;
const usd=m=>'$'+(m/1e6).toLocaleString('en-US',{maximumFractionDigits:6});
const unsupported=e=>/unknown (console )?action|unsupported action|未知操作/i.test(String(e?.message??e));
function fee(f,samples,fmt){
  if(!f||!n(f.knownSamples)||!f.knownSamples)return '未记录';
  const v=f.overflow?'溢出':f.amount==null?'未知':fmt(f.amount);
  return `${v}（${f.knownSamples}/${samples} 条${n(f.requests)?' · '+f.requests+' 次请求':''}）`;
}
const known=(m,samples,fmt)=>!m||!n(m.knownSamples)||!m.knownSamples?'未记录':
  (m.overflow||m.total==null?'溢出':fmt(m.total,m.knownSamples))+(m.knownSamples<samples?`（仅 ${m.knownSamples}/${samples} 条已知）`:'');
export const rateText=(rate,den,passes)=>n(den)&&den>0&&typeof rate==='number'?`${(rate*100).toFixed(0)}%（${n(passes)?passes:'?'}/${den}）`:'无有效分母';

export function mountPerformance({api,can,anchor}){
  if(!anchor)return null;
  let repo='',seq=0,data=null;
  const panel=el('article','panel bg-panel');panel.hidden=true;
  const det=el('details','bg-details');det.id='modelPerf';
  const sum=el('summary');sum.append(el('h2',null,'项目模型表现'),el('small','md-muted','按任务类型、难度、渠道、型号与推理强度聚合'));
  const status=el('p','md-status'),body=el('div','bg-body'),refresh=el('button','ghost','刷新');
  status.setAttribute('role','status');refresh.type='button';refresh.id='modelPerfRefresh';
  refresh.onclick=()=>{data=null;void load()};
  const bar=el('div','bg-bar');bar.append(refresh);
  det.append(sum,bar,status,body);panel.append(det);anchor.after(panel);
  det.addEventListener('toggle',()=>{if(det.open&&!data)void load()});
  function clear(){++seq;data=null;body.replaceChildren();status.textContent=''}
  async function load(){
    const want=repo,my=++seq;body.replaceChildren();
    if(!can('model_performance')){status.textContent='';return}
    if(!want){refresh.disabled=true;status.textContent='';body.append(emptyState('请先选择项目','全局视图不读取项目表现。请在顶部「项目」下拉中选择具体项目。'));return}
    refresh.disabled=false;status.textContent='正在读取…';
    try{
      const r=await api('model_performance',{repoPath:want});
      if(my!==seq||want!==repo)return;
      data=r;status.textContent='读取于 '+fmtTime(Date.now())+' · '+want;paint(r);
    }catch(e){if(my===seq&&want===repo){status.textContent='';body.replaceChildren(emptyState('读取失败',unsupported(e)?'当前后端版本不支持项目模型表现':e.message))}}
  }
  function group(g,min){
    const li=el('li','bg-req perf-row'),S=g.samples;
    const head=el('strong',null,[taskName(g.taskType),DIFF[g.difficulty]??g.difficulty??'难度未记录'].join(' · '));
    li.append(head,el('code',null,[CH[g.channel]??g.channel??'渠道未记录',g.model??'型号未记录',g.effort??'强度未记录'].join(' · ')));
    if(g.insufficientSamples)li.append(el('span','pill','小样本'));
    // 「最终通过」含返工后通过，与「首次通过」区分，避免误读。
    li.append(el('small','md-muted',`样本 ${S} · 首次通过率 ${rateText(g.firstPassRate,g.firstPassDenominator,g.firstPasses)} · 最终通过 ${g.accepted}（含返工后通过） · 退回 ${g.rejected} · 超时 ${g.timeouts} · 未核实 ${g.unverified}`));
    const d=el('details','bg-sub');d.append(el('summary',null,'详情'));
    const c=g.charges??{};
    d.append(
      kv('有效分母',n(g.firstPassDenominator)?`${g.firstPassDenominator}（未核实 ${g.unverified} 条不计入，也不算首次通过）`:'未记录'),
      kv('小样本',g.insufficientSamples?`是：有效分母不足 ${min}，仅供参考`:'否'),
      kv('返工',known(g.rework,S,t=>t+' 次')),
      kv('平均耗时',known(g.durationMs,S,(t,k)=>fmtDuration(t/k))),
      kv('人工介入',g.manualIntervention?.knownSamples?`${g.manualIntervention.tasks}/${g.manualIntervention.knownSamples} 条`:'未记录'),
      kv('实扣',fee(c.actual,S,usd)),kv('估算',fee(c.estimate,S,usd)));
    for(const s of Array.isArray(c.subscription)?c.subscription:[])d.append(kv('订阅 · '+s.unit,fee(s,S,a=>a+' '+s.unit)));
    d.append(kv('费用覆盖',[`无费用记录 ${c.missingSamples??'?'}`,`未结账 ${c.unsettledSamples??'?'}`,`含冲突费用 ${c.conflictedSamples??'?'}`].join(' · ')+' 条（冲突费用不计入金额，任务本身仍计入）'));
    li.append(d);return li;
  }
  function paint(r){
    const groups=Array.isArray(r?.groups)?r.groups:[],min=n(r?.minSamples)?r.minSamples:5;
    body.replaceChildren(kv('统计范围',`最近最多 ${r?.runLimit??20} 条工作流 · 已读 ${r?.runs??'?'} 条 · 已结束 ${r?.closedRuns??'?'} 条`));
    // 三类缺口的影响范围不同：前三项整条不计入；冲突费用只剔除对应费用；溢出只影响该项合计。
    const pos=v=>n(v)&&v>0;
    const dropped=[['缺回执步骤',r?.missingReceipts],['无效记录',r?.invalidRows],['冲突任务',r?.conflictedTasks]].filter(([,v])=>pos(v));
    const lines=[];
    if(dropped.length)lines.push(dropped.map(([k,v])=>k+' '+v).join(' · ')+'：这些任务整条未计入下列统计。');
    if(pos(r?.conflictedCharges))lines.push(`冲突费用 ${r.conflictedCharges} 笔：仅这些费用不计入金额，所属任务的通过率、耗时等仍照常统计，并在详情「费用覆盖」中标为含冲突费用。`);
    if(pos(r?.overflowedTotals))lines.push(`溢出合计 ${r.overflowedTotals} 项：仅对应的那一项数值显示为「溢出」，同组其他指标照常统计。`);
    for(const t of lines)body.append(el('p','md-warn',(t===lines[0]?'缺失覆盖：':'')+t));
    if(!groups.length){body.append(emptyState('暂无可统计的样本','完成并核验工作流后，这里会按项目聚合表现。'));return}
    const ul=el('ul','bg-list');ul.append(...groups.map(g=>group(g,min)));body.append(ul);
  }
  return {
    project(path){const p=String(path??'');if(p===repo)return;repo=p;clear();if(det.open)void load()},
    sync(){panel.hidden=!can('model_performance');if(panel.hidden&&det.open)det.open=false},
    reload(){if(det.open&&!panel.hidden){data=null;void load()}},
  };
}
