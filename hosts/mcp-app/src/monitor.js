import {effectiveStatus} from './run-ui.js';

const filters={all:'全部',running:'进行中',waiting:'待处理',done:'已完成',failed:'异常'};
const statusNames={succeeded:'已完成',degraded:'降级完成',failed:'失败',cancelled:'已取消',running:'进行中',blocked:'等待处理',stale:'进度待核实',pending:'待启动',awaiting:'等待接管'};
function task(r,live=false){
  const steps=r.steps??[],st=effectiveStatus(r);
  const node=steps.find(s=>s.status==='blocked')??steps.find(s=>s.status==='failed')??steps.find(s=>s.nodeId===r.activeNodeId)??steps.find(s=>s.status==='running');
  const final=['succeeded','degraded','failed','cancelled'].includes(st);
  const waiting=!final&&(st!=='running'||node?.status==='blocked'||node?.status==='failed');
  const group=waiting?'waiting':st==='running'?'running':st==='succeeded'||st==='degraded'?'done':'failed';
  const why=node?.blockReason;
  const failedReview=node?.nodeId==='delivery:review'&&node.status==='failed';
  const label=st==='stale'?'进度待核实':st==='awaiting'?'等待接管':
    !final&&['budget','budget_exceeded'].includes(why)?'预算受限':
    !final&&node?.status==='blocked'&&(why==='approval'||why==='ask_question'||node.nodeId==='gate')?'待拍板':
    failedReview?'审查未通过':
    !final&&node?.status==='failed'?'步骤失败':statusNames[st]??'状态待核实';
  const detail=live?[r.agent,r.slot].filter(Boolean).join(' · '):
    [node?.title||node?.nodeId,node?.actualAgent||node?.agent,r.runId?.slice(0,8)].filter(Boolean).join(' · ');
  return {group,label,title:r.goal||r.title||'未命名任务',detail,agent:r.agent,kind:live?'live':'run',id:live?r.jobId:r.runId,
    attention:waiting||failedReview};
}
export function summarize({runs=[],jobs=[],latest,budget,pools=[]}){
  const ids=new Set(runs.map(r=>r.runId)),steps=new Set(runs.flatMap(r=>(r.steps??[]).map(s=>s.jobId).filter(Boolean)));
  const rows=runs.map(r=>task(r));
  const unknown=jobs.filter(j=>j.projectKnown===false).length;
  for(const j of jobs)if(j.projectKnown!==false&&!ids.has(j.runId)&&!steps.has(j.jobId))rows.push(task(j,true));
  const rank={waiting:0,running:1,failed:2,done:3};
  rows.sort((a,b)=>rank[a.group]-rank[b.group]);
  const queue=rows.filter(r=>r.attention);
  if(latest&&['failed','unknown'].includes(latest.status))queue.push({kind:'review',id:latest.jobId,label:latest.status==='failed'?'上次独审未通过':'独审结果待核实',title:'历史暂存树 '+(latest.treeHash?.slice(0,8)||'未知')});
  const alerts=(warnings,scope)=>{
    const seen=new Set();
    for(const w of warnings??[]){
      if(!w?.message||seen.has(w.message))continue;
      seen.add(w.message);queue.push({kind:'budget',label:scope+(w.level==='critical'?' · 严重':''),title:w.message});
    }
    return seen.size;
  };
  alerts(budget?.warnings,'预算');
  for(const p of pools){
    if(alerts(p.warnings,'共享额度'))continue;
    if(p.stale||p.failed||p.status==='exhausted')queue.push({kind:'budget',label:'共享额度',title:(p.id||'订阅池')+(p.stale||p.failed?' · 快照待更新':' · 已用尽')});
  }
  return {rows,queue,unknown};
}

export function mountMonitor({$,node,button,api,can,visible,project,openRun,openReview,openBudget}){
  let generation=0,last=0,filter='all',snapshot=null,jobs=null,signature='',failed=[],pending=false;
  const tab=$('monitorFilters'),queue=$('monitorQueue'),list=$('monitorRows');
  function live(){
    $('liveTab').click();$('liveTab').scrollIntoView({block:'center'});
  }
  $('monitorLive').onclick=live;
  $('monitorBudget').onclick=openBudget;
  function open(r){
    if(r.kind==='run')return openRun(r.id);
    if(r.kind==='review')return openReview(r.id);
    if(r.kind==='budget')return openBudget();
    live();
    const row=[...$('jobs').querySelectorAll('.job-row')].find(x=>x.dataset.jobId===r.id&&x.dataset.agent===r.agent);
    if(row){row.tabIndex=-1;row.focus({preventScroll:true});row.scrollIntoView({block:'center'})}
  }
  function render(){
    if(!snapshot)return;
    const {rows,queue:todo,unknown}=summarize({...snapshot,jobs:jobs??[]});
    const incomplete=failed.length>0||!jobs,partial=!jobs||failed.includes('工作流不可用');
    const sig=JSON.stringify([rows,todo,unknown,filter,failed,!!jobs,snapshot.latest]);
    if(sig===signature)return;
    signature=sig;
    const focused=document.activeElement?.dataset?.mcKey;
    const oldTop=list.scrollTop,oldQ=queue.scrollTop;
    $('monitorCount').textContent=incomplete?'部分数据':String(todo.length);
    $('monitorInfo').textContent=[!jobs?'后台任务不可用':'',...failed,unknown?unknown+' 项未标明项目，仅在下方后台任务显示':''].filter(Boolean).join(' · ');
    $('monitorInfo').hidden=!$('monitorInfo').textContent;
    const item=(r,compact)=>{
      const b=button('',()=>open(r));b.className='mcItem';b.dataset.group=r.group||'waiting';
      b.dataset.mcKey=[compact,r.kind,r.id||r.title].join('-');
      const txt=node('span'),tag=node('span',r.label);
      tag.className='mcTag';txt.append(node('strong',r.title));
      if(!compact&&r.detail)txt.append(node('small',r.detail));
      if(compact)txt.append(node('small',r.kind==='budget'?'核对预算与额度':r.kind==='review'?'查看历史回执':r.kind==='live'?'查看后台任务':r.label==='待拍板'?'查看等待确认的步骤，回宿主对话拍板':'查看步骤与执行记录'));
      b.append(tag,txt,node('span','›'));return b;
    };
    queue.replaceChildren(...todo.map(r=>item(r,true)));
    if(!todo.length)queue.append(node('p',incomplete?'可用记录中暂无待办，请核对缺失来源。':'暂无待办'));
    const receipt=$('monitorReceipt'),r=snapshot.latest;
    receipt.hidden=!r;
    if(r){
      receipt.textContent='上次独审 · '+({running:'进行中',passed:'已通过',failed:'未通过',unknown:'待核实'}[r.status]||'未知')+' ›';
      receipt.onclick=()=>openReview(r.jobId);
    }
    for(const [key,title] of Object.entries(filters)){
      const b=tab.querySelector('[data-filter="'+key+'"]');
      b.textContent=title+' '+(partial?'—':rows.filter(r=>key==='all'||r.group===key).length);
      b.setAttribute('aria-pressed',String(key===filter));
    }
    const matches=rows.filter(r=>filter==='all'||r.group===filter);
    list.replaceChildren(...matches.map(r=>item(r,false)));
    if(!matches.length)list.append(node('p',incomplete?'当前可用数据中没有匹配任务。':rows.length?'该状态下暂无任务。':'尚无任务。可在 01 阵型调控预览工作流。'));
    list.scrollTop=oldTop;queue.scrollTop=oldQ;
    if(focused)[...document.querySelectorAll('[data-mc-key]')].find(x=>x.dataset.mcKey===focused)?.focus({preventScroll:true});
  }
  for(const [key,title] of Object.entries(filters)){
    const b=button(title,()=>{filter=key;list.scrollTop=0;render()});b.dataset.filter=key;tab.append(b);
  }
  async function refresh(force=false){
    if(!visible()||document.hidden||!force&&(pending||Date.now()-last<8000))return;
    const path=project(),n=++generation;
    if(!path)return;
    pending=true;last=Date.now();
    const read=async(action,params)=>{try{return can(action)?await api(action,params):null}catch{return null}};
    const [history,receipt,budget,subs]=await Promise.all([
      read('workflow_run_list',{limit:20}),read('quick_review_latest'),read('budget_snapshot',{repoPath:path}),read('subscription_list')]);
    if(n!==generation||project()!==path)return;
    pending=false;
    failed=[];
    if(!Array.isArray(history?.runs))failed.push('工作流不可用');
    if(!receipt)failed.push('独审记录不可用，请确认项目已绑定且为 Git 仓库');
    if(!budget)failed.push('预算不可用');
    if(!Array.isArray(subs?.pools))failed.push('共享额度不可用');
    snapshot={runs:Array.isArray(history?.runs)?history.runs:[],latest:receipt?.latest,budget,pools:Array.isArray(subs?.pools)?subs.pools:[]};
    $('monitorTime').textContent='更新于 '+new Date().toLocaleTimeString();
    render();
  }
  function sync(s,changed){
    if(changed||!project()){
      ++generation;last=0;pending=false;filter='all';signature='';snapshot=null;
      queue.replaceChildren();list.replaceChildren();$('monitorTime').textContent='';
      $('monitorInfo').hidden=true;$('monitorReceipt').hidden=true;$('monitorCount').textContent='…';
      for(const b of tab.children){b.textContent=filters[b.dataset.filter];b.removeAttribute('aria-pressed')}
    }
    $('monitorMain').hidden=!project();$('monitorEmpty').hidden=!!project();
    $('monitorBudget').hidden=!project()||!can('budget_snapshot')&&!can('subscription_list');
    jobs=Array.isArray(s.activeJobs)?s.activeJobs:null;
    if(project()&&!snapshot)list.textContent='正在读取项目记录…';
    void refresh(true);
  }
  return {sync,refresh,updateJobs(next){jobs=next;if(visible()&&project())render()}};
}
