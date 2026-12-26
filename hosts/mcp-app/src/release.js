import build from '../../../core/build.json' with {type:'json'};
import {entries,panelRequired} from '../../../core/release-status.mjs';
import {groups,summarize} from '../../../core/release-summary.mjs';
const short=b=>b?.build?b.version+' · '+b.build.slice(0,8):'未读到';
const key=r=>r.instance+'_'+r.view;
const messages={checked:'已重新检测',loaded:'已刷新设置和本地目录',cached:'已刷新设置，模型目录为缓存或备用',held:'已读取，保留编辑现场，未覆盖设置',error:'未能刷新，请在原窗口重试'};
export function mountRelease({$,node,api,dirty,reloadSettings,can,probePlan,fullProbe,upgrade,panelGuard=()=>({}),context=()=>({})}){
  const chips=$('releaseChips'),list=$('releaseList'),hint=$('releaseHint'),refresh=$('releaseRefresh'),update=$('releaseUpdate');
  const view=crypto.randomUUID(),dialog=$('releaseDialog');
  let selected=false,busy=false,queued=false,enabled=false,last=0,open='',data,pending,replies=[],notice='',running=false;
  const missed=new Map(),more=$('checkMore'),options=$('checkOptions');
  let startup,models='',testing=false;
  const syncButtons=()=>{refresh.disabled=more.disabled=busy||!!pending||testing||running};
  const describe={passed:'后台启动通过，测试服务已释放',existing:'复用原连接',failed:'后台启动失败',skipped:'未确认登记，已跳过'};
  function startupNote(){
    if(!startup)return '';
    if(startup.busy)return '其他窗口正在验证启动';
    if(startup.unavailable&&startup.reason==='public_single_dir')return '单目录安装不适用受管启动验证';
    if(!startup.rows)return '无法启动验证，请核对安装和当前版本';
    const values=Object.values(startup.rows),count=s=>values.filter(v=>v===s).length;
    return [count('passed')?'启动验证通过 '+count('passed')+' 项':'',count('existing')?'复用 '+count('existing')+' 项':'',
      count('failed')?'失败 '+count('failed')+' 项':'',count('skipped')?'跳过 '+count('skipped')+' 项':''].filter(Boolean).join(' · ');
  }
  const mine=r=>r.instance===data.instance&&r.view===view;
  let expanded=false,diagnostics='',page=0;
  function row(r){
    const card=node('div'),head=node('div'),state=node('span',r.state);
    card.className='release-row'+(mine(r)?' current':'');head.className='release-head';state.dataset.ok=String(r.state==='已生效');
    head.append(node('strong',r.label+(r.probe?' · 新连接探测':'')+(mine(r)?' · 此窗口':'')),state);card.append(head);
    if(r.instance&&r.started!==false){
      const versions=node('div');versions.className='release-versions';
      versions.append(node('span','服务 '+short(r.service)),node('span','面板 '+(panelRequired(r.entry)?short(r.panel):'不适用')));
      const meta=[r.jobs>0?r.jobs+' 项任务':'',r.draft?'有未保存设置':'',new Date(r.at).toLocaleTimeString('zh-CN')];
      card.append(versions,node('small',meta.filter(Boolean).join(' · ')));
    }
    card.append(node('p',!r.panel&&panelRequired(r.entry)&&r.state==='待核验'?'服务已连接 · 面板未确认':r.note));
    const reason={waiting:'等待服务空闲，稍后自动复查',panel:'保留原面板，等待空闲且可核验的侧栏',failed:'已保留原服务，点「重新检测」可重试交接',switched:'原连接已切换，工作流已复核',restart:'需要单独重连经纬'}[r.transition];
    if(reason)card.append(node('small',reason));
    if(r.refreshable&&r.view&&!r.expired&&!r.probe&&!data.partial&&can('release_poll')){
      const b=node('button','刷新状态');b.type='button';b.dataset.target=key(r);b.disabled=!!pending;
      b.onclick=()=>check(key(r));card.append(b);
    }
    return card;
  }
  function render(){
    const focus=document.activeElement?.dataset;
    for(const r of data.rows){
      const target=key(r);
      if(!missed.has(target))continue;
      const miss=missed.get(target);
      if(r.at>miss.at)missed.delete(target);
      else if(r.state!=='失败'){
        r.unresponsive=!miss.error;r.state=miss.error?'失败':'待核验';
        r.note=miss.error?'连接已响应，工作流核验失败。':'未收到新回执，唤醒原窗口后重试。';
      }
    }
    if(startup?.rows&&(startup.build!==data.disk?.build||Date.now()-startup.at>120000))startup=null;
    data.startup=startup;
    for(const k of missed.keys())if(!data.rows.some(r=>key(r)===k))missed.delete(k);
    const current=data.rows.find(mine);
    const buttons=[];
    let summary;
    for(const [name,ids] of Object.entries(groups)){
      const s=summarize(data,ids);
      const {label,tone,version,installed,status,reason}=s;
      const here=ids.includes(current?.entry);
      const b=node('button'),dot=node('i');dot.className='glyph';b.type='button';b.dataset.group=name;
      b.className='conn-chip '+tone+(here?' current':'');
      b.title=[name,label,installed&&status!=='已更新'?'已更新':'',here?'此窗口':'',reason].filter(Boolean).join(' · ');
      b.setAttribute('aria-label',b.title);b.setAttribute('aria-expanded',String(name===open));b.setAttribute('aria-controls','releaseList');
      const text=node('span',status),number=node('small',version||'');
      text.className='version-state';text.prepend(dot);
      if(installed&&status!=='已更新'){
        const tick=node('span','✓');tick.className='version-tick';tick.title='已更新';
        number.append(tick);
      }
      b.append(node('span',name),number,text);b.onclick=()=>{open=open===name?'':name;expanded=false;diagnostics='';page=0;render()};buttons.push(b);
      if(open===name)summary=s;
    }
    chips.replaceChildren(...buttons);
    list.hidden=!summary;list.replaceChildren();
    if(summary){
      const {rows,status,reason,registration,installed}=summary;
      const box=node('div');box.className='release-summary';
      box.append(node('strong',open+(installed&&status!=='已更新'?' · 已更新':'')+' · '+status),node('span',reason));
      function toggle(id,text,click){
        const btn=node('button',text);btn.type='button';btn.dataset.detail=id;
        btn.onclick=()=>{click();render()};box.append(btn);
      }
      if(current?.transition==='failed'&&((current.entry==='antigravity'&&open==='Antigravity')||(['codex','legacy'].includes(current.entry)&&open==='Codex'))){
        const retry=node('button','重试交接');retry.type='button';retry.disabled=!!pending||testing||running;
        retry.onclick=()=>void check('all');box.append(retry);
      }
      toggle('more',expanded?'收起详情':'详情',()=>{expanded=!expanded;diagnostics='';page=0});
      list.append(box);
      if(expanded){
        box.append(node('span',groups[open].map((id,i)=>[entries[id],registration[i],describe[startup?.rows?.[id]]].filter(Boolean).join(' · ')).join('　')));
        for(const id of groups[open]){
          const h=data.history?.[id];
          if(h)toggle('logs-'+id,diagnostics===id?'收起诊断':entries[id]+' · 历史 '+h.count+' / 探测 '+h.tests,()=>{
            diagnostics=diagnostics===id?'':id;page=0;if(diagnostics)void check();
          });
        }
        for(const r of rows)list.append(row(r));
        const h=data.history?.[diagnostics];
        if(page>0&&h&&data.historyPage===page&&page*10>=h.count+h.tests){
          page=Math.max(0,Math.ceil((h.count+h.tests)/10)-1);
          queued=true;
        }else if(h&&data.historyPage===page){
          const notes=node('div');notes.className='release-summary';
          const pages=Math.ceil((h.count+h.tests)/10);
          notes.append(node('strong',entries[diagnostics]+' · '+(page+1)+' / '+pages+' 页 · 不计入当前状态'));
          for(const x of h.latest)notes.append(node('small',(x.probe?'探测':'历史')+' '+x.version+' · '+new Date(x.at).toLocaleString('zh-CN')));
          if(page>0)toggle('prev','上一页',()=>{page--;void check()});
          if(page+1<pages)toggle('next','下一页',()=>{page++;void check()});
          list.append(notes);
        }
      }
    }
    if(focus?.detail)Array.from(list.querySelectorAll('button')).find(b=>b.dataset.detail===focus.detail)?.focus({preventScroll:true});
    if(focus?.group)buttons.find(b=>b.dataset.group===focus.group)?.focus({preventScroll:true});
    if(focus?.target)Array.from(list.querySelectorAll('button')).find(b=>b.dataset.target===focus.target)?.focus({preventScroll:true});
    const info=current?.entry==='unknown'?'当前连接尚未识别平台。':data.partial?'共享回执不可用，仅核对此窗口。':'';
    hint.textContent=[notice,startupNote(),models,info].filter(Boolean).join('　');
  }
  function progress(){
    if(!pending)return;
    const {id,targets,until,unsent=[],unavailable=0,services=[],unsentServices=[]}=pending;
    const answered=r=>r?.replies?.find(a=>a.id===id&&a.until===until+5000&&(a.answeredAt??r.at)<=until);
    const states=targets.map(target=>answered(data.rows.find(r=>key(r)===target))?.state).filter(Boolean);
    const serviceReplies=services.filter(target=>answered(data.rows.find(r=>!r.view&&r.instance===target))).length;
    const missing=targets.length-states.length+services.length-serviceReplies;
    if(missing&&Date.now()<until)notice='正在检测…';
    else{
      let errors=0;
      for(const target of [...targets,...services,...unsent,...unsentServices]){
        const r=data.rows.find(row=>key(row)===target||!row.view&&row.instance===target);
        if(!r)continue;
        const reply=answered(r),error=reply?.state==='error'&&!pending.reload;
        if(error)errors++;
        if(!reply||error)missed.set(key(r),{at:r.at,error});
        else missed.delete(key(r));
      }
      const incomplete=missing||unsent.length||unsentServices.length||unavailable;
      notice=pending.reload?(messages[states[0]]||'未能刷新，请稍后重试。'):
        (errors?'部分检查失败 · ':'')+(incomplete?'部分连接未确认 · ':'')+'已检测 '+new Date().toLocaleTimeString('zh-CN');
      pending=null;
    }
  }
  async function check(request){
    if(!enabled){data=null;chips.replaceChildren();list.replaceChildren();list.hidden=true;hint.textContent='此面板 '+short(build)+' · 服务暂不支持版本检查。';return;}
    if(busy){if(!request)queued=true;else hint.textContent='正在核对，请稍后重试。';return;}
    if(request&&(pending||testing||running))return;
    if(request==='start'||request==='all'){startup=undefined;models='';notice=''}
    busy=true;last=Date.now();syncButtons();
    if(request==='all'||request==='start')hint.textContent=request==='start'?'正在后台验证启动…':'正在检测…';
    for(const button of list.querySelectorAll('button'))button.disabled=true;
    try{
      replies=replies.filter(a=>a.until>Date.now());
      const opts=can('release_poll')?{panelReplies:replies,...(request?{panelRequest:request}:{})}:{};
      data=await api('release_check',{panelVersion:build.version,panelBuild:build.build,panelView:view,
        panelDirty:dirty(),panelSelection:selected,...context(),...opts,...(diagnostics&&data?.history?{historyPage:page}:{})});
      if(!data.rows.some(mine))throw Error();
      if(request==='start')startup=data.startup??{unavailable:true};
      if(data.sent)pending={...data.sent,reload:request!=='all'&&request!=='start'};
      if(request&&!data.sent)notice='已读取版本，其他窗口不支持主动核验。';
      progress();render();
      return data.startup;
    }catch{
      data=null;pending=null;notice='';chips.replaceChildren();list.replaceChildren();list.hidden=true;
      hint.textContent='未能核对，请检查原窗口连接后重新检测。';
    }finally{busy=false;syncButtons();if(queued){queued=false;void check();}}
  }
  let polling=false;
  async function tick(){
    if(!enabled||polling||busy)return;
    polling=true;
    try{
      if(can('release_poll')&&data){
        const guard=panelGuard();
        if(guard.panelReady&&(pending||testing||running||queued))guard.panelReady=false;
        const result=await api('release_poll',{panelView:view,...guard});
        const incoming=Array.isArray(result)?result:result.items;
        if(result.recheck===true)queued=true;
        if(incoming.some(t=>t.kind==='upgrade'||t.kind==='restore')&&!busy&&!pending&&!queued&&!running&&!testing&&!selected){
          await upgrade?.(view,()=>!busy&&!pending&&!queued&&!running&&!testing&&!selected);
        }
        const fresh=incoming.filter(t=>t.until>Date.now()&&!replies.some(a=>a.id===t.id));
        if(fresh.length){
          const edits=fresh.filter(t=>t.kind==='reload');
          let state='checked';
          if(edits.length){
            try{state=await reloadSettings(Math.min(...edits.map(t=>t.until)));}
            catch{state='error';}
            if(state==='loaded'||state==='cached')selected=false;
            notice=messages[state];
          }
          replies.push(...fresh.map(t=>({id:t.id,until:t.until+5000,state:t.kind==='reload'?state:'checked'})));
          replies=replies.slice(-16);queued=true;
        }
      }
    }catch{/* The sender will time out without a matching reply. */}
    finally{
      polling=false;
      if(queued||pending||Date.now()-last>45000){queued=false;await check();}
    }
  }
  // Optional local recheck for the embedding shell. No ticket or settings reload.
  refresh.addEventListener('warp-check-view',event=>{
    if(enabled&&!busy&&!pending&&!running&&context().panelReady===true){
      event.preventDefault();
      void check();
    }
  });
  refresh.onclick=()=>check('all');
  $('checkClose').onclick=()=>options.close();
  const full=options.querySelector('[data-check="full"]');
  let plan;
  more.onclick=()=>{
    plan=probePlan?.();
    const count=plan?.agents?.length||0;
    full.disabled=!count||!can('connectivity_probe');
    $('fullCost').textContent=full.disabled?'暂无可测试代理或已有测试正在运行':
      '启动验证、刷新模型目录并实测。每个代理一次，最多调用 '+count+' 次，仅发送固定回显测试词。';
    options.showModal();
  };
  for(const item of options.querySelectorAll('[data-check]'))item.onclick=async()=>{
    if(!options.open||item.disabled)return;
    options.close();
    const mode=item.dataset.check;
    if(mode!=='full')return check(mode);
    const approved=plan;
    if(!approved?.agents?.length||!can('connectivity_probe')||busy||pending||testing||running)return;
    const report=await check('start');
    const singleDir=Boolean(report?.unavailable&&report.reason==='public_single_dir');
    if(!report?.rows&&!singleDir){if(data){models='启动验证未完成，未调用模型';render()}return}
    testing=true;syncButtons();models='正在测试模型…';render();
    try{
      const result=await fullProbe(approved);
      const rows=Object.values(result?.results??{}).filter(r=>!r.skippedUninstalled);
      const skipped=approved.agents.length-rows.length;
      models=rows.length?'模型连通 '+rows.filter(r=>r.ok).length+' / '+rows.length+(skipped?' · 跳过 '+skipped+' 项':''):'没有可测试的模型';
    }catch{models='模型测试未完成，请查看代理连通'}
    finally{testing=false;syncButtons();if(data)render()}
  };
  update.onclick=()=>dialog.showModal();
  $('releaseCancel').onclick=()=>dialog.close();
  $('releaseConfirm').onclick=async()=>{
    dialog.close();if(running||!can('release_rehearse'))return;
    running=true;update.disabled=true;hint.textContent='正在临时目录演练更新与回退…';
    try{
      const result=await api('release_rehearse',{confirm:true});
      notice='演练通过 · 已核对 '+result.count+' 个文件并回退到 '+result.restored+'，配置与历史未变。正式版未切换。';
    }catch{notice='演练未通过，正式版未切换。请检查隔离包后重试。';}
    finally{running=false;update.disabled=false;hint.textContent=notice;}
  };
  let timer=setInterval(tick,2500);
  window.addEventListener('pagehide',()=>clearInterval(timer));
  window.addEventListener('pageshow',e=>{if(e.persisted){timer=setInterval(tick,2500);void check();}});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)void tick()});
  return {
    view,
    async inspect(){
      if(busy||pending||polling||running||testing)throw Error('busy');
      if(!enabled||!data||data.partial)throw Error('窗口暂不可交接');
      const fresh=await api('release_check',{panelVersion:build.version,panelBuild:build.build,panelView:view,
        panelDirty:dirty(),panelSelection:selected,...context(),panelReplies:replies});
      if(fresh.partial||fresh.instance!==data.instance||fresh.view!==view||busy||pending||running)throw Error('窗口状态已变化');
      const rows=fresh.rows.filter(r=>r.instance===fresh.instance&&r.view&&!r.expired);
      if(rows.length!==1||rows[0].view!==view)throw Error('multiple');
      const {entry,instance,view:page,at,service,panel,checked,draft,jobs,state,probe}=rows[0];
      return {entry,instance,view:page,at,service,panel,disk:fresh.disk,checked,draft,jobs,state,probe};
    },
    ready(value,force=false){
      enabled=value;
      more.hidden=!enabled||!can('release_poll')||!can('connectivity_probe')||can('release_rehearse');
      const demo=can('release_rehearse');update.disabled=running||!demo;update.hidden=!demo;
      update.textContent=demo?'统一更新 · 演练':'统一更新';
      update.title=demo?'仅操作临时副本':'没有获准安装的目标包';
      if(force||!last||!enabled||Date.now()-last>45000)void check();
    },
    selection(value){selected=value;queueMicrotask(()=>void check());}
  };
}
