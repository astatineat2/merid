import {fmtDuration,fmtInt,fmtTime,emptyState,statusPill} from './ui.js';
import {paintRunHistory} from './run-ui.js';
import {createDesktopControl} from './desktop-control.js';
import {mountQuotas} from './quotas.js';
import {mountBudget} from './budget.js';
import {mountPerformance} from './performance.js';
const apps={all:'全部',agy:'Antigravity',codex:'Codex',claude:'Claude',dsh:'DSH'};
const names={'cc-switch':'CC Switch 账本',jsonl:'原生本地日志','bridge-ledger':'本插件账本'};
const showTime=fmtTime;
const tokens=new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:1});
const pct=n=>(n*100).toFixed(1)+'%';
const money=n=>n==null?'未定价':'$'+n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:6});
export function mountReports({web,api,$,node,button,message,can=()=>false}){
  function table(head,rows,num=[]){const wrap=node('div'),el=node('table'),tr=node('tr');wrap.className='table-scroll';wrap.append(el);
    head.forEach((h,i)=>{const th=node('th',h);if(num.includes(i))th.className='num';tr.append(th)});el.createTHead().append(tr);const body=el.createTBody();
    for(const values of rows){const row=body.insertRow();values.forEach((value,i)=>{const cell=row.insertCell();if(num.includes(i))cell.className='num';
      if(value instanceof Element)cell.append(value);else{cell.textContent=value??'—';if(typeof value==='string'&&value.length>36)cell.title=value}})}
    if(!rows.length)wrap.append(emptyState('没有符合条件的记录','换一个时间范围或筛选条件试试。'));return wrap;
  }
  function pager(current,total,pages,change){const bar=node('div');bar.className='pager';const prev=button('← 上一页',()=>change(current-1)),next=button('下一页 →',()=>change(current+1));
    prev.className=next.className='ghost';prev.disabled=current<=1;next.disabled=current>=pages;
    bar.append(prev,node('small',`第 ${current} / ${Math.max(1,pages)} 页 · 共 ${fmtInt(total)} 条`),next);return bar;
  }
  function bars(buckets){const ns='http://www.w3.org/2000/svg',make=(tag,attrs={})=>{const e=document.createElementNS(ns,tag);for(const [k,v] of Object.entries(attrs))e.setAttribute(k,v);return e};
    const W=600,H=156,top=16,base=128;
    const svg=make('svg',{viewBox:`0 0 ${W} ${H}`,role:'img','aria-label':'各时段真实消耗 Tokens'}),max=Math.max(1,...buckets.map(b=>b.realTokens)),width=W/buckets.length;
    for(const f of [1,.5,0]){const y=base-(base-top)*f;svg.append(make('line',{x1:0,x2:W,y1:y,y2:y,class:f===0?'base':'grid'}))}
    const peak=make('text',{x:W,y:top-5,'text-anchor':'end'});peak.textContent='峰值 '+tokens.format(max);svg.append(peak);
    const gap=Math.min(4,width*.25);
    buckets.forEach((b,i)=>{const h=Math.max(1,(base-top)*b.realTokens/max);
      const r=make('rect',{class:'bar-rect'+(b.realTokens?'':' zero'),x:i*width+gap/2,y:base-h,width:Math.max(1,width-gap),height:h,rx:Math.min(3,width/4)}),title=make('title');
      title.textContent=`${showTime(b.time)} · ${fmtInt(b.realTokens)} Tokens`;r.append(title);svg.append(r);
      if(i===0||i%Math.ceil(buckets.length/6)===0){const tick=make('text',{x:i*width+gap/2,y:H-6});const d=new Date(b.time);tick.textContent=buckets.length===24?d.getHours()+':00':(d.getMonth()+1)+'/'+d.getDate();svg.append(tick)}
    });return svg;
  }
  const quotas=mountQuotas({api,can,$});
  let app='all',scope='all',mode='requests',up=1,useq=0;
  const chips=Object.entries(apps).map(([k,v])=>{const b=button(v,()=>{app=k;up=1;usage()});b.dataset.app=k;return b});$('apps').append(...chips);
  async function usage(){const seq=++useq;budget?.sync();quotas?.();for(const b of chips)b.setAttribute('aria-pressed',b.dataset.app===app);
    $('scopeAll').setAttribute('aria-pressed',scope==='all');$('scopeBridge').setAttribute('aria-pressed',scope==='bridge');
    $('logTab').setAttribute('aria-pressed',mode==='requests');$('modelsTab').setAttribute('aria-pressed',mode==='models');
    try{const r=await api('usage_query',{app,scope,range:$('usageRange').value,tzOffsetMinutes:new Date().getTimezoneOffset(),page:up,pageSize:20});if(seq!==useq)return;
      $('kpis').replaceChildren(...[['总成本',r.totalRequests&&r.unpricedCount===r.totalRequests?'未定价':'$'+r.totalCostUsd.toFixed(2),r.unpricedCount?`${r.unpricedCount} 条未定价`:null],['总请求数',fmtInt(r.totalRequests)],['真实消耗 Tokens',tokens.format(r.realTokens),r.aggregateTokens||r.missingUsage?'另有 '+fmtInt(r.aggregateTokens||0)+' 总量未拆分 · '+fmtInt(r.missingUsage||0)+' 条未上报':null],['缓存命中率',pct(r.cacheHitRate)]].map(([name,value,note])=>{const box=node('div');box.append(node('small',name),node('strong',value));if(note)box.append(node('small',note));return box}));
      const prefix=scope==='bridge'?'仅本插件 · ':'数据源：';
      $('sourcePill').textContent=prefix+([...new Set(Object.values(r.sources))].map(s=>names[s]||s).join(' + ')||'暂无记录');
      const hasData=r.buckets?.some(b=>b.realTokens>0);
      $('chart').replaceChildren(hasData?bars(r.buckets):r.aggregateTokens||r.missingUsage?emptyState('缺少分项数据','仅上报总量的任务单独列出，不计入趋势。'):emptyState('这段时间还没有消耗','发起一次任务后，这里会按时段画出真实 Tokens 走势。'));
      const models=mode==='models',count=models?r.modelCount:r.total;
      const view=models?table(['模型','请求数','真实 Tokens','仅总量','缓存命中率','成本'],r.byModel.map(m=>[m.model,fmtInt(m.totalRequests),fmtInt(m.realTokens),m.aggregateTokens?fmtInt(m.aggregateTokens):m.missingUsage?'未上报':'—',pct(m.cacheHitRate),m.unpricedCount===m.totalRequests?'未定价':money(m.totalCostUsd)+(m.unpricedCount?'（部分未定价）':'')]),[1,2,3,4,5]):
        table(['时间','应用','模型','成本','新增输入','输出','缓存读取','缓存写入','仅总量','耗时'],r.rows.map(v=>[showTime(v.time),apps[v.app]??v.app,v.model,money(v.costUsd),...(v.source==='bridge-ledger'?['—','—','—','—',v.aggregateTokens==null?'未上报':fmtInt(v.aggregateTokens)]:[fmtInt(v.freshIn),fmtInt(v.out),fmtInt(v.cacheRead),fmtInt(v.cacheWrite),'—']),fmtDuration(v.durationMs)]),[3,4,5,6,7,8,9]);
      $('usageRows').replaceChildren(view,pager(up,count,Math.ceil(count/(models?r.modelPageSize:r.pageSize)),n=>{up=n;usage()}));
      $('syncTime').textContent='最近同步 '+showTime(r.syncedAt)+(Object.keys(r.sources).length?' · '+Object.entries(r.sources).map(([a,s])=>apps[a]+'：'+(names[s]||s)).join('；'):'');
    }catch(e){if(seq===useq){$('kpis').replaceChildren();$('chart').replaceChildren();$('usageRows').replaceChildren(emptyState('查询失败',e.message));message(e.message,true)}}
  }
  // 预算与订阅：折叠在用量页明细之后；旧后端（无 budget_snapshot / subscription_list）不挂载。展开后才首次读取。
  // 项目模型表现先挂载，预算随后插在用量卡之后，最终顺序：用量 → 预算 → 表现。
  const perf=mountPerformance({api,can,anchor:$('syncTime')?.closest('article')});
  const budget=mountBudget({api,can,message,anchor:$('syncTime')?.closest('article')});
  $('refreshUsage').onclick=()=>{usage();budget?.reload();perf?.reload()};$('usageRange').onchange=()=>{up=1;usage()};
  $('scopeAll').onclick=()=>{scope='all';up=1;usage()};$('scopeBridge').onclick=()=>{scope='bridge';up=1;usage()};
  for(const [id,value] of [['logTab','requests'],['modelsTab','models']])$(id).onclick=()=>{mode=value;up=1;usage()};
  let hp=1,hseq=0,rseq=0,jobsView='live',previewVersion=0,lastState,runRows=[],selectedRunId=null;
  const desk=createDesktopControl({api,can,message,onChanged:()=>{if(jobsView==='runs')void loadRunHistory()}});
  function originBadge(v){const e=node('small',v==='bridge'?'本插件':'外部');e.className=v==='bridge'?'badge':'badge dim';return e}
  async function history(){const seq=++hseq;$('historyRows').replaceChildren(emptyState('正在读取历史…'));
    try{const r=await api('history_query',{agent:$('histAgent').value,includeExternal:$('external').checked,showExternalTitles:$('titles').checked&&$('external').checked,page:hp,pageSize:15});if(seq!==hseq)return;
      $('historyRows').replaceChildren(table(['结束时间','来源','代理','模型','任务','状态','耗时','Tokens'],r.rows.map(v=>[showTime(v.endedAt),originBadge(v.origin),v.agent,v.model,v.title,statusPill(v.status),fmtDuration(v.durationMs),fmtInt(v.tokens)]),[6,7]),pager(hp,r.total,Math.ceil(r.total/r.pageSize),n=>{hp=n;history()}));
    }catch(e){if(seq===hseq)$('historyRows').replaceChildren(emptyState('读取失败',e.message))}
  }
  // 按住历史列表内的按钮 / 勾选框时暂缓整表重绘与软刷新：否则节点状态回读或监控刷新会在鼠标抬起前销毁按钮，点击丢失。
  // 抬起后（click 已派发）再合并执行一次；pointercancel / 失焦 / 超时兜底释放，避免卡住。项目切换不暂缓。
  let pressed=false,pendPaint=false,pendSoft=false,pressTimer=null;
  function release(){
    if(!pressed)return;
    pressed=false;clearTimeout(pressTimer);pressTimer=null;
    const soft=pendSoft,paint=pendPaint;pendSoft=pendPaint=false;
    if(soft){desk.reset(false);if(jobsView==='runs')void loadRunHistory();else if(paint)renderRunHist()}
    else if(paint)renderRunHist();
  }
  const pane=$('runHistoryPane');
  if(pane){
    pane.addEventListener('pointerdown',e=>{
      if(e.button!==0||!e.target?.closest?.('button,input,label'))return;
      pressed=true;clearTimeout(pressTimer);pressTimer=setTimeout(release,3000);
    },true);
    const later=()=>{if(pressed)setTimeout(release,0)};
    document.addEventListener('pointerup',later,true);
    document.addEventListener('pointercancel',later,true);
    window.addEventListener('blur',later);
  }
  function renderRunHist(){
    // 刷新失败后保留错误提示，直到下一次读取成功。迟到的状态回调也不能重绘旧列表。
    if(runRows===null||jobsView!=='runs')return;
    if(pressed){pendPaint=true;return}
    const focused=pane?.contains(document.activeElement)?document.activeElement?.dataset:null;
    paintRunHistory(pane,runRows,{api,selectedRunId,onSelect:id=>{desk.clearReceipts();selectedRunId=id;renderRunHist()},
      renderStepExtra:(li,step,run)=>desk.render(li,run,step,renderRunHist)});
    if(focused?.receiptId){
      const buttons=[...pane.querySelectorAll('button[data-receipt-id]')].filter(b=>b.dataset.receiptId===focused.receiptId);
      (buttons.find(b=>b.dataset.receiptClose===focused.receiptClose)??buttons[0])?.focus({preventScroll:true});
    }
  }
  let lastHistoryRead=0;
  async function loadRunHistory(quiet=false){
    lastHistoryRead=Date.now();
    const seq=++rseq;
    if(!runRows?.length)$('runHistoryPane').replaceChildren(emptyState('正在读取工作流历史…'));
    try{
      const r=await api('workflow_run_list',{limit:20});
      if(seq!==rseq)return;
      const next=Array.isArray(r.runs)?r.runs:[];
      if(quiet&&next.length&&runRows?.length===next.length&&next.every((r,i)=>
        r.runId===runRows[i].runId&&r.version===runRows[i].version&&r.stale===runRows[i].stale&&
        r.steps?.every((s,j)=>s.stale===runRows[i].steps?.[j]?.stale)))return;
      runRows=next;
      if(selectedRunId&&!runRows.some(x=>x.runId===selectedRunId)){desk.clearReceipts();selectedRunId=null}
      desk.syncReceipts(runRows);
      renderRunHist();
    }catch(e){
      if(seq!==rseq)return;
      runRows=null;selectedRunId=null;desk.clearReceipts();
      $('runHistoryPane').replaceChildren(emptyState('读取失败',e.message));
    }
  }
  function setJobsView(view){
    if(view!=='runs'){desk.clearReceipts();pane?.replaceChildren()}
    jobsView=view;
    $('jobs').hidden=view!=='live';
    $('historyPane').hidden=view!=='history';
    if($('runHistoryPane'))$('runHistoryPane').hidden=view!=='runs';
    $('liveTab').setAttribute('aria-pressed',String(view==='live'));
    $('historyTab').setAttribute('aria-pressed',String(view==='history'));
    if($('runHistoryTab'))$('runHistoryTab').setAttribute('aria-pressed',String(view==='runs'));
    if(view==='history'){++rseq;history()}
    else if(view==='runs'){++hseq;return loadRunHistory()}
    else{++hseq;++rseq;recent()}
  }
  $('liveTab').onclick=()=>setJobsView('live');$('historyTab').onclick=()=>setJobsView('history');
  if($('runHistoryTab'))$('runHistoryTab').onclick=()=>setJobsView('runs');
  for(const id of ['histAgent','external','titles'])$(id).onchange=()=>{hp=1;$('titles').disabled=!$('external').checked;history()};
  async function recent(){const seq=++previewVersion;if(web||!lastState||lastState.activeJobs.length||jobsView!=='live')return;
    $('jobs').replaceChildren(emptyState('暂无运行中的任务','外部 AI 在后台干活时，会实时出现在这里。'));
    try{const rows=$('external').checked?lastState.recentHistory??[]:(await api('history_query',{includeExternal:false,pageSize:3})).rows;
      if(seq!==previewVersion)return;
      if(rows.length){const head=node('h3','最近完成');head.className='sub-title';const list=node('ul');list.className='mini-list';
        for(const v of rows){const li=node('li');li.append(node('time',showTime(v.endedAt)),node('b',v.agent),node('span',v.title));list.append(li)}
        $('jobs').append(head,list)}
      const more=button('查看全部历史 →',()=>setJobsView('history'));more.className='ghost';$('jobs').append(more);
    }catch(e){if(seq===previewVersion)message(e.message,true)}
  }
  return {usage,openBudget:path=>budget?.open(path),async openRun(id){
    desk.clearReceipts();selectedRunId=id;
    await setJobsView('runs');
    if(jobsView!=='runs'||selectedRunId&&selectedRunId!==id)return;
    const row=[...pane.querySelectorAll('button[data-run-id]')].find(n=>n.dataset.runId===id);
    if(row){row.focus({preventScroll:true});row.scrollIntoView({block:'center'})}
    else if(!selectedRunId)message('记录已移出最近 20 条或暂不可用，请刷新核对。',true);
  },retryRuns(){
    if(jobsView==='runs'&&Date.now()-lastHistoryRead>=5000)void loadRunHistory(true)
  },refreshRuns(){if(jobsView==='runs')void loadRunHistory()},monitor(s,projectChanged){
    if(projectChanged){++rseq;runRows=[];selectedRunId=null;pane?.replaceChildren();pressed=pendPaint=pendSoft=false;clearTimeout(pressTimer);pressTimer=null}
    lastState=s;budget?.sync();perf?.sync();perf?.project(s?.repoPath);recent();if(jobsView==='history')history();
    // 按住按钮期间的软刷新推迟到抬起后，避免清掉状态缓存、重绘列表导致点击丢失。
    if(pressed&&!projectChanged){pendSoft=true;return}
    desk.reset(projectChanged);if(jobsView==='runs')loadRunHistory()}};
}
