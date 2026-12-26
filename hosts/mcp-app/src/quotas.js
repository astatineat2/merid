import {fmtTime} from './ui.js';
const sources={
  agy:['Antigravity','5h week','%','当前 CLI 账号'],
  go:['OpenCode Go','5h week month','%','本机授权'],
  ping:['Claude · PingCodes','day week month','$','本机授权'],
  now:['Now Coding','day week','¥','本机授权'],
  // Keep earlier manual entries readable without offering them as a new source.
  personal:['个人日限（历史记录）','day','¥']
};
const portals={go:'https://opencode.ai/console',ping:'https://api.pingcodes.cc/subscriptions',now:'https://nowcoding.ai/console/topup'};
const titles={'5h':'5 小时',day:'每日',week:'每周',month:'每月'};
const el=(tag,text,cls)=>{const e=document.createElement(tag);if(text!=null)e.textContent=text;if(cls)e.className=cls;return e};
const btn=(t,f,c='ghost')=>{const b=el('button',t,c);b.type='button';b.onclick=f;return b};
const small=t=>el('small',t);
const amount=n=>Number(n.toFixed(3));
const frequency=m=>!m?'仅手动':m%60?'每 '+m+' 分钟':'每 '+m/60+' 小时';
const due=a=>a.auto&&(!a.secondary||a.minutes&&!a.paused)&&Date.now()-a.attempt>=(a.secondary?a.minutes:5)*60000;
const date=t=>new Date(t).toLocaleString('zh-CN',{year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
function left(t){
  let m=Math.ceil((t-Date.now())/60000);
  if(m<=0)return '已到重置时间，待更新';
  return (m>=1440?Math.floor(m/1440)+' 天 ':'')+(m>=60?Math.floor(m/60)%24+' 小时 ':'')+(m%60)+' 分后重置';
}
function gauge(w,stale){
  const remain=w.blocked?0:Math.max(0,(w.limit-w.used)/w.limit*100);
  const ratio=remain>0&&remain<0.1?'<0.1':amount(Math.floor(remain*10+1e-8)/10);
  const tone=stale||w.reset&&w.reset<=Date.now()?'past':!remain?'exhausted':remain<20?'low':remain<=50?'mid':'good';
  const row=el('div',null,'qc-meter '+tone),p=el('progress');
  p.max=100;p.value=remain;p.setAttribute('aria-label',titles[w.key]+'剩余');
  row.append(el('span',titles[w.key]),p,el('b',remain?'剩余 '+ratio+'%':'已耗尽'));
  const detail=el('div',null,'qc-sub');
  if(w.unit!=='%')detail.append(small('已用 '+w.unit+amount(w.used)+' / '+w.unit+amount(w.limit)));
  if(w.reset){const s=small(left(w.reset));s.title=date(w.reset);detail.append(s)}
  if(detail.childNodes.length)row.append(detail);
  return row;
}
export function mountQuotas({api,can,$}){
  const root=$('quotaCenter');
  if(!root)return;
  const header=el('div',null,'qc-head'),summary=small(''),message=el('small','','qc-note'),grid=el('div',null,'qc-grid');
  const all=btn('全部刷新',()=>refresh(true)),add=btn('＋ 添加账号',()=>edit('add'),'');
  header.append(el('h2','订阅额度'),summary,all,add);
  message.setAttribute('role','status');root.append(header,message,grid);
  let rows=[],busy=false,dialog,checked=0;
  const available=()=>can('quota_accounts')&&can('quota_change');
  const visible=()=>available()&&!$('usage').hidden&&!document.hidden;
  const send=(method,args)=>api('quota_change',{method,acknowledged:true,...args});
  function card(a){
    const [title,,,bind]=sources[a.provider],box=el('section',null,'qc-card');
    const head=el('div',null,'qc-line');
    const label=el('div');label.append(small(title),el('h3',a.name));
    const status=a.paused?'暂停更新':a.auto?(a.secondary&&!a.minutes?'仅手动':'自动更新'):'手动记录';
    head.append(label,el('span',(a.secondary?'备用 · ':'')+status,'qc-tag'));box.append(head);
    const stale=!a.auto||!!a.error||Date.now()-a.at>(a.secondary?(a.minutes?a.minutes+10:60)*60000:600000);
    if(!a.plans.length)box.append(el('p',a.at?'没有生效中的套餐':'尚无额度记录'));
    for(const plan of a.plans){
      const expired=plan.end&&Date.now()>=plan.end;
      if(plan.name)box.append(el('strong',plan.name,'qc-plan'));
      for(const w of plan.rows)box.append(gauge(w,stale||expired));
      if(!plan.rows.length)box.append(small('未设置日限或周限'));
      if(plan.end)box.append(small((expired?'已到期 · ':'到期 ')+date(plan.end)));
    }
    const stamp=a.at?fmtTime(a.at):'';
    let note=a.paused&&!a.secondary?'上次同步 '+stamp+' · 切回此账号后自动更新':a.error?a.error+' · 显示上次数据 '+stamp:
      !a.at?'':a.auto?(stale?'数据已过期 · ':'更新于 ')+stamp:'记录于 '+stamp;
    if(!a.auto&&a.at&&Date.now()-a.at>86400000)note='历史记录 · '+stamp;
    const foot=el('div',null,'qc-foot');
    if(a.secondary){
      if(a.paused)note+=' · 已暂停，请手动重试';
      else if(a.auto&&a.minutes)note+=due(a)?' · 等待刷新':' · 下次 '+fmtTime(a.attempt+a.minutes*60000);
      const setting=btn(frequency(a.minutes)+' ▾',()=>edit('schedule',a));
      setting.setAttribute('aria-label','设置备用账号刷新频率');
      foot.append(el('small','刷新频率'),setting);
    }
    if(note)foot.append(el('small',note,a.error&&!a.paused?'qc-error':''));
    const ops=el('div',null,'qc-ops');
    const main=a.auto?btn(a.secondary?'立即刷新':a.error&&!a.paused?'重试':'刷新',()=>refresh(true,a.id)):btn('更新记录',()=>edit('manual',a));
    ops.append(main);
    if(bind&&!a.auto)ops.append(btn(a.secondary?'绑定备用助手':bind,()=>edit('bind',a)));
    const more=el('details');more.append(el('summary','管理'));
    const tools=el('div',null,'qc-ops');
    if(portals[a.provider]){
      const link=el('a','前往查询');link.href=portals[a.provider];link.target='_blank';link.rel='noreferrer noopener';tools.append(link);
    }
    tools.append(btn('改名',()=>edit('rename',a)));
    if(a.auto)tools.append(btn('解除绑定',()=>edit('unbind',a)));
    tools.append(btn('移除',()=>edit('remove',a)));
    more.append(tools);foot.append(ops,more);box.append(foot);
    return box;
  }
  function render(){
    const auto=rows.filter(a=>a.auto).length,paused=rows.filter(a=>a.paused).length;
    const manualOnly=rows.filter(a=>a.secondary&&a.auto&&!a.paused&&!a.minutes).length;
    summary.textContent=(auto-paused-manualOnly)+' 项自动'+(paused?' · '+paused+' 项暂停':'')+' · '+(rows.length-auto+manualOnly)+' 项手动';
    all.disabled=busy||!auto;add.disabled=busy;
    all.title=auto?'刷新自动更新的账号':'请先绑定自动查询账号';
    if(!rows.length){
      const blank=el('div',null,'qc-blank');blank.append(el('strong','还没有订阅账号'),small('可添加 Antigravity、OpenCode Go、Claude 或 Now Coding，分别查看余量与重置时间。'));
      grid.replaceChildren(blank);return;
    }
    const expanded=[...grid.querySelectorAll('details')].map(d=>d.open);
    grid.replaceChildren(...rows.map(card));
    grid.querySelectorAll('details').forEach((d,i)=>{d.open=!!expanded[i]});
    if(busy)grid.querySelectorAll('button').forEach(b=>{b.disabled=true});
  }
  async function refresh(force=false,id){
    if(busy||dialog||!visible())return;
    root.hidden=false;busy=true;
    if(!force)message.textContent='';
    if(force)message.textContent='正在刷新…';
    try{
      rows=(await api('quota_accounts')).accounts;
      const targets=rows.filter(a=>a.auto&&(!id||id===a.id)&&(force||due(a)));
      if(!targets.length&&force)message.textContent='没有可自动刷新的账号';
      if(targets.length)message.textContent='正在刷新 '+targets.length+' 个账号…';
      render();
      let failed=0,skipped=0,paused=0;
      for(const a of targets){
        if(!force&&!visible())break;
        try{
          rows=(await send(force?'refresh':'due',{id:a.id})).accounts;
          const result=rows.find(x=>x.id===a.id);
          if(result?.paused)paused++;else if(!result||result.error)failed++;else if(result.at===a.at)skipped++;
        }catch{failed++}
      }
      if(targets.length)message.textContent=!force&&!visible()?'已暂停后台刷新':'已更新 '+(targets.length-failed-skipped-paused)+' 项'+(paused?'，'+paused+' 项暂停':'')+(failed?'，'+failed+' 项失败':'')+(skipped?'，'+skipped+' 项刚刚更新过':'');
    }catch{message.textContent='读取失败，请重试'}
    finally{busy=false;checked=Date.now();render()}
  }
  function edit(method,a={}){
    if(dialog||busy)return;
    const d=dialog=el('dialog',null,'qc-dialog'),form=el('form'),warn=el('small','','qc-error');
    const input=(type,value='')=>{const n=el('input');n.type=type;n.value=value;n.autocomplete='off';return n};
    const field=(t,v,host=form)=>{const l=el('label',t);l.append(v);host.append(l);return v};
    const title={add:'添加账号',manual:'更新记录',rename:'修改名称',bind:'绑定自动查询',remove:'移除账号',unbind:'解除绑定',schedule:'设置刷新频率'}[method];
    form.append(el('h2',title+(a.name?' · '+a.name:'')));
    let collect=()=>({});
    if(method==='add'||method==='rename'){
      const pick=el('select');for(const [k,v] of Object.entries(sources))if(k!=='personal')pick.append(new Option(v[0],k));
      if(method==='add')field('额度来源',pick);
      const name=field('账号别名',input('text',a.name));name.placeholder='例如 主账号、备用账号';name.required=true;name.maxLength=32;
      const hint=small('');form.append(hint);
      pick.onchange=()=>{
        const n=rows.filter(x=>x.provider==='agy').length;
        hint.textContent=method==='add'&&pick.value==='agy'&&n
          ?n===1?'将标记为备用账号，添加后可绑定本机备用助手。':'已有两个反重力账号，请管理现有卡片。'
          :sources[a.provider||pick.value][3]?'添加后可手动记录或绑定自动查询。':'此项使用手动记录，不需要登录凭证。';
      };
      pick.onchange();collect=()=>({pool:{name:name.value,provider:pick.value}});
    }else if(method==='schedule'){
      const pick=field('备用账号',el('select')),options=[0,5,15,30,60,180,360,720];
      for(const m of options)pick.append(new Option(frequency(m),String(m)));
      pick.append(new Option('自定义','custom'));
      pick.value=options.includes(a.minutes)?String(a.minutes):'custom';
      const custom=field('间隔分钟数（5–1440）',input('number',a.minutes||30));
      custom.min='5';custom.max='1440';custom.required=true;
      pick.onchange=()=>{custom.disabled=pick.value!=='custom';custom.parentElement.hidden=custom.disabled};
      pick.onchange();
      form.append(small('仅在用量页可见时自动查询。立即刷新和全部刷新不受间隔限制。'+(!a.auto?'请先绑定备用助手以启用查询。':'')));
      collect=()=>({pool:{minutes:custom.disabled?Number(pick.value):custom.valueAsNumber}});
    }else if(method==='manual'){
      const [,keys,unit]=sources[a.provider],old=a.plans[0],dateInput=t=>input('datetime-local',t?new Date(t-new Date(t).getTimezoneOffset()*60000).toISOString().slice(0,16):'');
      const num=v=>{const e=input('number',v);e.min='0';e.step='any';return e};
      form.append(small('填写已用值，空白周期将跳过。时间按本机时区填写。'));
      const groups=keys.split(' ').map(key=>{
        const p=old?.rows.find(w=>w.key===key),wrap=el('div',null,'qc-fields');
        const used=field(titles[key]+'已用 '+unit,num(p?.used),wrap);
        if(unit==='%')used.max='100';
        const limit=unit==='%'?null:field('上限 '+unit,num(p?.limit),wrap);
        const reset=field('下次重置（可选）',dateInput(p?.reset),wrap);
        form.append(wrap);return {key,used,limit,reset};
      });
      const end=field('套餐到期（可选）',dateInput(old?.end));
      const time=e=>e.value?new Date(e.value).getTime():null;
      collect=()=>({snapshot:{end:time(end),rows:groups.filter(x=>x.used.value!=='').map(w=>({
        key:w.key,used:w.used.valueAsNumber,limit:w.limit?.valueAsNumber??100,reset:time(w.reset)
      }))}});
    }else if(method==='bind'){
      form.append(el('p',a.secondary?'通过本机备用助手查询已授权的第二个账号。若未配置，请先在 Windows 中启用经纬备用任务。':a.provider==='agy'?'绑定当前 Antigravity 账号。切换账号后保留上次额度，切回后自动恢复查询。':
        '请在本机 Windows 窗口授权。'+(a.provider==='ping'?'请使用 PingCodes 的 Claude 分组 API Key。仅查询 api.pingcodes.cc 的订阅用量，不接受网页登录令牌。未返回周期额度时保留手动记录。':a.provider==='now'?'需要已获授权的系统访问令牌和数字用户 ID。':'需要 Go API Key。')+'验证后由当前 Windows 用户加密保存。'),
        small('绑定成功将替换手动记录。'+(a.secondary?'备用账号刷新频率为'+frequency(a.minutes)+'。':'打开用量页时每 5 分钟查询一次。')));
    }else form.append(el('p',a.provider==='agy'
      ?'只清除经纬中的绑定和额度记录，不退出 Google 或删除系统任务。'+(method==='remove'&&!a.secondary&&rows.some(x=>x.secondary)?'剩余卡片将改用当前 CLI，身份不符时保留旧数据。':'')
      :'将清除本机授权和额度记录，不影响官方订阅。'));
    const bar=el('div',null,'qc-ops'),cancel=btn('取消',()=>d.close()),ok=el('button',method==='bind'?'继续授权':method==='remove'?'确认移除':method==='unbind'?'确认解绑':'保存');
    bar.append(cancel,ok);form.append(warn,bar);d.append(form);document.body.append(d);
    d.oncancel=e=>{if(busy)e.preventDefault()};
    d.onclose=()=>{dialog=null;d.remove()};
    form.onsubmit=async e=>{
      e.preventDefault();if(busy)return;
      busy=true;ok.disabled=cancel.disabled=true;warn.className='';warn.textContent=method==='bind'?(a.provider==='agy'?'正在查询额度…':'请在经纬授权窗口完成验证…'):'';
      try{
        rows=(await send(method,{id:a.id,...collect()})).accounts;
        message.textContent=title+'成功';d.close();
      }catch(err){warn.className='qc-error';warn.textContent=err.message||'保存失败，请重试'}
      finally{busy=false;ok.disabled=cancel.disabled=false;render()}
    };
    d.showModal();
  }
  setInterval(()=>{
    if(!visible()||busy||dialog)return;
    if(rows.some(due))refresh();
    else if(Date.now()-checked>=60000)refresh();
    else if(!root.contains(document.activeElement))render();
  },15000);
  document.addEventListener('visibilitychange',()=>{if(visible())refresh()});
  return ()=>refresh();
}
