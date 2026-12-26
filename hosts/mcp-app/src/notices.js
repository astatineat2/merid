// 工作流分级通知：复用监控页刷新与实时轮询，不另起定时器。
const KINDS={
  blocked:['阻塞','bad'],
  budget:['预算','warn'],
  decision:['待拍板','run'],
  stage:['阶段','muted'],
  completed:['完成','ok'],
};
const LIMIT=8,POLL_GAP=10000;
const READ='workflow_notices',UPDATE='workflow_notice_update';

function fmtAt(ms){
  if(!Number.isFinite(ms))return '';
  try{return new Date(ms).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})}catch{return ''}
}
function normalize(r){
  if(!r||!Array.isArray(r.items))throw Error('通知数据格式无效');
  const items=r.items.filter(x=>x&&typeof x.id==='string'&&typeof x.kind==='string');
  return {items,unread:Number.isFinite(r.unread)?Math.max(0,r.unread):items.filter(x=>!x.read).length,muted:r.muted===true};
}

export function mountNotices({api,can,$,node,button,message,getProject}){
  const panel=$('noticePanel'),list=$('noticeList'),badge=$('noticeUnread'),muteBtn=$('noticeMute'),readAll=$('noticeReadAll'),status=$('noticeStatus');
  let seq=0,data=null,lastAt=0,busy=false,updating=false,failed=false,pending=null;

  const enabled=()=>can(READ);
  const writable=()=>can(UPDATE);
  const unreadOf=d=>d?d.items.filter(x=>!x.read).map(x=>x.id):[];
  // 作废进行中的写入：旧请求返回后既不写数据、不报错，也不解锁新请求。
  function dropPending(){pending=null;updating=false}

  function paint(){
    panel.hidden=!enabled();
    if(panel.hidden)return;
    const canWrite=writable()&&!!data&&!updating;
    badge.hidden=!data||data.unread<=0;
    badge.textContent=data?String(data.unread>99?'99+':data.unread):'';
    badge.title=data?`${data.unread} 条未读`:'';
    muteBtn.hidden=readAll.hidden=!writable();
    muteBtn.disabled=!canWrite;
    muteBtn.setAttribute('aria-pressed',String(data?.muted===true));
    muteBtn.textContent=data?.muted?'已静音':'静音';
    muteBtn.title=data?.muted?'已静音：点击恢复提醒':'静音后不再主动提醒，通知仍可在此查看';
    const unreadIds=unreadOf(data);
    readAll.disabled=!canWrite||!unreadIds.length;
    readAll.textContent=unreadIds.length?`全部已读（${unreadIds.length}）`:'全部已读';
    readAll.title=unreadIds.length?`将 ${unreadIds.length} 条未读标为已读（列表仅显示最新 ${LIMIT} 项）`:'没有未读通知';
    status.classList.toggle('warn',failed);
    status.textContent=failed?(data?'通知刷新失败，以下为上次读取的内容':'通知读取失败，请点「刷新看板」重试'):(data?'':'正在读取通知…');
    if(!data){list.replaceChildren();return}
    const shown=data.items.filter(x=>x.kind!=='log'&&KINDS[x.kind])
      .toSorted((a,b)=>(Number(b.at)||0)-(Number(a.at)||0)).slice(0,LIMIT);
    if(!shown.length){
      const empty=node('li','暂无工作流通知');empty.className='notice-empty';
      list.replaceChildren(empty);return;
    }
    list.replaceChildren(...shown.map(item=>{
      const [text,tone]=KINDS[item.kind];
      const li=node('li');li.className='notice-row'+(item.read?' is-read':'');
      const pill=node('span',text);pill.className='pill '+tone;
      const body=node('div');body.className='notice-body';
      const msg=node('span',String(item.message??''));msg.className='notice-msg';
      const metaParts=[fmtAt(item.at)];
      if(Number(item.count)>1)metaParts.push('×'+Number(item.count));
      if(item.runId)metaParts.push('运行 '+String(item.runId).slice(0,8)+(item.nodeId?' · '+String(item.nodeId):''));
      const meta=node('small',metaParts.filter(Boolean).join(' · '));
      if(item.runId)meta.title=String(item.runId)+(item.nodeId?' / '+String(item.nodeId):'');
      body.append(msg,meta);
      li.append(pill,body);
      if(!item.read&&writable()){
        const b=button('已读',()=>update({readIds:[item.id]}));
        b.className='ghost';b.disabled=updating;b.setAttribute('aria-label','标记已读：'+String(item.message??''));
        li.append(b);
      }
      return li;
    }));
  }

  async function refresh(){
    if(!enabled()){seq++;data=null;failed=false;busy=false;dropPending();paint();return}
    if(updating)return;
    const n=++seq,project=getProject();
    busy=true;lastAt=Date.now();
    try{
      const r=normalize(await api(READ,{}));
      if(n!==seq||project!==getProject())return;
      data=r;failed=false;
    }catch{
      if(n!==seq||project!==getProject())return;
      failed=true;
    }finally{if(n===seq)busy=false}
    paint();
  }

  async function update(params){
    if(!writable()||!data||updating)return;
    const token={n:++seq,project:getProject()};
    pending=token;updating=true;busy=false;paint();
    const current=()=>pending===token&&token.n===seq&&token.project===getProject();
    try{
      const r=normalize(await api(UPDATE,params));
      if(!current())return;
      data=r;failed=false;
    }catch(e){
      if(current())message('通知更新失败：'+(e?.message??e),true);
    }finally{
      // 只有仍归属当前请求的写入才能解锁；被作废的旧请求不触碰新状态。
      if(pending===token){dropPending();paint()}
    }
  }

  muteBtn.onclick=()=>{if(data)void update({muted:!data.muted})};
  readAll.onclick=()=>{
    const ids=unreadOf(data);
    if(ids.length)void update({readIds:ids});
  };

  return {
    // 看板刷新时调用；项目切换时清空旧数据，避免串项目显示。
    sync(projectChanged=false){
      if(projectChanged){seq++;data=null;failed=false;busy=false;dropPending()}
      else if(pending&&!writable())dropPending(); // 失去写入能力：作废进行中的写入并解锁
      paint();
      void refresh();
    },
    // 复用实时轮询，按间隔节流。
    poll(){
      if(!enabled()||busy||updating||Date.now()-lastAt<POLL_GAP)return;
      void refresh();
    },
  };
}
