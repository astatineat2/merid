const names={codex:'Codex 代理',claude:'Claude',dsh:'DSH',gemini:'Antigravity'};
const roles={advisor1:'顾问一',advisor2:'顾问二',builder:'开发',review:'审查'};
export function diagnostics(s,pools=[],accounts=[],now=Date.now()){
  const lanes={...s.workflow?.lanes,review:s.workflow?.delivery?.review};
  return Object.entries(names).map(([id,name])=>{
    const h=s.health?.[id==='gemini'?'agy':id],a=s.agentAvailability?.agents?.[id],e=s.connectivity?.agents?.[id];
    const missing=h?.available===false||h?.appServerAvailable===false||h?.headlessAvailable===false;
    const stale=e&&(e.stale||now-e.checkedAt>(s.connectivity?.ttlMs??1800000));
    const reason=missing?a?.reason||h.error:stale?'':a?.reason;
    const auth=/401|未登录|请登录|login required|not logged in/i.test(reason||'');
    const login=h?.loggedIn===true?'已登录':h?.loggedIn===false?'未登录':auth?'需核验':'未知';
    const hint=missing?'检查 CLI 安装、路径及子命令':auth?'重新登录后复测':/403/.test(reason)?'核对渠道与模型权限':/429|额度/.test(reason)?'检查额度或等待限流解除':stale?'上次结果过期，请复测':a?.status==='ok'?'回显已验证':a?.status==='fail'?'核对网络与模型名后复测':'可按需测试回显';
    const quota=pools.filter(p=>p.channels?.includes(id)).map(p=>p.failed||p.stale?'池快照失效':p.status==='exhausted'?'池已耗尽':p.status==='available'?'渠道池可用 '+(p.windows??[]).map(w=>w.name+' '+(w.available??'未知')+(w.unit??'')).join(' / '):'池状态未知');
    if(id==='gemini')for(const a of accounts.filter(x=>x.provider==='agy'&&!x.secondary)){
      const rows=(a.plans??[]).filter(p=>!p.end||p.end>now).flatMap(p=>p.rows??[]);
      if(rows.length)quota.push(!a.at||a.error||a.paused||now-a.at>(a.minutes||60)*120000?'AGY 记录待更新':'AGY 记录 '+rows.map(w=>w.key+' '+(w.blocked?'受限':Number.isFinite(w.limit)&&Number.isFinite(w.used)?Math.max(0,w.limit-w.used)+' 剩余':'未知')).join(' / '));
    }
    const role=Object.keys(roles).filter(k=>lanes[k]?.agent===id).map(k=>roles[k]).join(' · ');
    return {id,name,role:role||'未分配',cli:missing?'不可用':h?.available?'已安装':'未知',login,testedAt:e?.checkedAt??null,
      summary:reason||hint,desktop:id==='gemini'?a?.desktopInstalled??null:null,
      echo:missing?'未就绪':stale?'已过期':e?.uncertain?'未核实':a?.checkedAt?a.label:'未实测',
      model:!missing&&!stale&&a?.checkedAt?(a.observedModel||e?.requestedModel&&'请求 '+e.requestedModel||'默认模型')+' · '+new Date(a.checkedAt).toLocaleTimeString():'',
      quota:quota.join(' · ')||'未知',note:[reason,hint].filter(Boolean).join(' · '),ok:!stale&&a?.status==='ok',bad:missing||!stale&&a?.status==='fail'};
  });
}
const stamp=t=>t?new Date(t).toLocaleString('zh-CN',{hour12:false,month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}):'';
// 每个代理一行，点开看详情。展开只读取本机记录，不调用模型。
export function mountAgentStatus({$,node,button,can,api,probe,confirmChoice,message,ready}){
  const list=$('agentRows'),opened=new Set();
  let state=null,quota={pools:[],accounts:[],loaded:false,partial:false},seq=0,busy=false,probing=false;
  async function loadQuota(){
    const n=++seq,read=key=>can(key)?api(key).catch(()=>null):null;
    const [p,q]=await Promise.all([read('subscription_list'),read('quota_accounts')]);
    if(n!==seq)return;
    quota={pools:p?.pools??[],accounts:q?.accounts??[],loaded:true,partial:!p||!q};
    render();
  }
  function detail(r){
    const box=node('div');box.className='agentDetail';box.id='agentDetail-'+r.id;
    const cell=(key,value,sub)=>{const c=node('div');c.append(node('small',key),node('b',value));if(sub)c.append(node('small',sub));box.append(c)};
    cell('安装',r.cli,r.desktop===null?'':'桌面端'+(r.desktop?'已安装':'未检测到'));
    cell('登录证据',r.login);
    cell('模型实测',r.echo,r.model||(r.testedAt?'上次 '+stamp(r.testedAt):''));
    cell('额度',quota.loaded?r.quota:'读取中…',quota.partial?'部分额度来源不可用':'仅供参考');
    cell('岗位',r.role,'按已保存阵型');
    cell('原因与建议',r.note);
    const demo=!!state.reviewTrial?.demo;
    const btn=button(probing?'正在测试…':'单独复测 · 1 次',async()=>{
      if(busy||probing||!ready())return;
      busy=true;
      try{if(await confirmChoice('单代理复测','将向 '+r.name+' 发送一次回显测试，可能消耗额度。不会发送项目内容。','确认复测')==='discard')await probe(r.id)}
      catch(e){message(e.message,true)}finally{busy=false}
    });
    btn.dataset.probe=r.id;
    btn.disabled=probing||r.cli==='不可用'||!can('connectivity_probe')||demo;
    if(demo)btn.title='演示项目不调用真实模型，请使用选择项目入口复测';
    box.append(btn);
    return box;
  }
  function render(){
    if(!state)return;
    const focus=list.contains(document.activeElement)?{...document.activeElement.dataset}:null;
    list.replaceChildren(...diagnostics(state,quota.pools,quota.accounts).map(r=>{
      const item=node('div'),head=button('',()=>{
        if(!opened.delete(r.id)){opened.add(r.id);void loadQuota()}
        render();
      });
      const open=opened.has(r.id),tone=r.ok?'ok':r.bad?'bad':'';
      item.className='agentRow';head.className='agentHead';head.dataset.agent=r.id;
      head.setAttribute('aria-expanded',String(open));
      if(open)head.setAttribute('aria-controls','agentDetail-'+r.id);
      const status=node('span',r.echo);status.className='agentState '+tone;
      const time=node('small',r.testedAt?'实测 '+stamp(r.testedAt):'无实测记录');
      const why=node('small',r.summary);why.className='agentWhy';
      const mark=node('span',open?'▾':'▸');mark.setAttribute('aria-hidden','true');
      head.append(node('b',r.name),status,time,why,mark);
      item.append(head);if(open)item.append(detail(r));
      return item;
    }));
    if(focus?.agent)list.querySelector('[data-agent="'+focus.agent+'"]')?.focus();
    else if(focus?.probe)list.querySelector('[data-probe="'+focus.probe+'"]')?.focus();
  }
  return {
    sync(s,changed){state=s;if(changed){opened.clear();quota.loaded=false}render();if(opened.size)void loadQuota()},
    setProbing(on){probing=Boolean(on);render()},
  };
}
