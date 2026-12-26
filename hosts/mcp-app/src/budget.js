// 用量页「预算与订阅」折叠模块。仅 textContent；关键写操作先冻结提交内容再显式确认；不依赖原生 confirm/prompt。
import {fmtTime,emptyState} from './ui.js';

const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=String(text);return e};
const pill=(t,tone='muted')=>el('span','pill '+tone,t);
const btn=(t,fn,cls='ghost')=>{const b=el('button',cls,t);b.type='button';b.onclick=fn;return b};
const input=(ph,type='text')=>{const i=el('input');i.type=type;if(ph)i.placeholder=ph;i.autocomplete='off';return i};
const field=(label,ctl,note)=>{const l=el('label','bg-field');l.append(el('span',null,label),ctl);if(note)l.append(el('small','md-muted',note));return l};
const select=(pairs,v)=>{const s=el('select');for(const [k,t] of pairs){const o=el('option',null,t);o.value=k;s.append(o)}if(v!=null)s.value=v;return s};
const kv=(k,...v)=>{const d=el('div','md-kv');d.append(el('span','md-k',k),...v.map(x=>x instanceof Node?x:el('span',null,x)));return d};
const num=s=>{const t=String(s??'').trim();return /^\d+(\.\d+)?$/.test(t)?Number(t):NaN};
const localInput=(t,sec)=>new Date(t-new Date(t).getTimezoneOffset()*60000).toISOString().slice(0,sec?19:16);
const unsupported=e=>/unknown (console )?action|unsupported action|未知操作/i.test(String(e?.message??e));
const MODES=[['elastic','弹性（常规额 + 机动额，动用机动额须说明理由）'],['strict','严格（超额即拒发）'],['shared','共享'],['observe','仅观察（分项超限仅提示，总额与全局上限仍拦截）']];
// 总额一律按对象自身的 mode/flex 计算：授权用授权自己的，策略用策略自己的；仅该对象 mode===elastic 时加其 flex。
const capTotal=o=>o?o.limit+(o.mode==='elastic'?(o.flex??0):0):null;
// 生效项目上限 = min(授权总额, 策略总额)；缺一方时取另一方。
const effCap=(a,p)=>{const x=capTotal(a),y=capTotal(p);return x!=null&&y!=null?Math.min(x,y):x??y};
const MODE_SHORT={elastic:'弹性',strict:'严格',shared:'共享',observe:'仅观察'};
const capNote=(o,B)=>(MODE_SHORT[o.mode]??o.mode??'模式未知')+' · 常规 '+money(o.limit,B)+(o.mode==='elastic'?' + 机动 '+money(o.flex??0,B):'（不含机动额）');
const poolLines=p=>[['订阅池',`${p.provider} · ${p.plan}`],['池 ID',p.id],['账户',p.account??'—'],['范围',p.scope??'—']];
const BASES=[['cc_usd','CC Switch 计价（美元）'],['provider','供应商账单'],['cny','人民币']];
const CHANNELS=[['codex','Codex'],['desktop','Desktop'],['dsh','DSH'],['gemini','Antigravity'],['claude','Claude']];
const POOL_STATUS={available:['可用','ok'],unknown:['未知','muted'],exhausted:['已用尽','bad']};
const REASONS={invalid_request_id:'缺少请求号',flex_reason_required:'动用机动额未说明理由',unverified_subscription_route:'订阅路由未核实',
  unbounded:'未提交可靠上界',over_limit:'超出常规额',over_budget:'超出预算',global_limit:'超出全局上限',basis_mismatch:'口径不符',
  project_limit:'超出项目限额',model_limit:'超出型号限额',task_limit:'超出任务限额',flex_limit:'超出机动额',duplicate_request:'请求号重复',
  unreliable_bound:'费用上界不可靠',project_unbounded:'项目未设上限',global_unbounded:'全局未设上限',
  project_basis_mismatch:'项目口径不符',global_basis_mismatch:'全局口径不符',model_unknown:'型号未知',task_unknown:'任务未知'};
const SOURCES={manual:'手动',builtin:'内置',custom:'自定义','cc-switch':'CC Switch'};
const reason=k=>REASONS[k]??k;
const label=(pairs,k)=>pairs.find(p=>p[0]===k)?.[1]??k??'—';
function money(v,basis){if(v==null)return '未知';const n=Number(v).toLocaleString('en-US',{maximumFractionDigits:6});return basis==='cny'?'¥'+n:basis==='cc_usd'?'$'+n:n+'（供应商单位）'}
function parsePairs(text,what){const out={};for(const [i,raw] of String(text).split(/\r?\n/).entries()){const line=raw.trim();if(!line)continue;
  const m=/^(.+?)\s*[=:：]\s*(\S+)$/.exec(line),v=m&&num(m[2]);if(!m||!Number.isFinite(v))return {error:`${what}第 ${i+1} 行格式应为 名称=金额`};out[m[1].trim()]=v}return {value:out}}

// 暂存确认：校验通过后锁定表单，冻结 payload，只有点「确认」才发送这份冻结内容。
function staged(fs,host,build,send){
  return()=>{
    host.replaceChildren();const r=build();
    if(r.error){host.append(el('p','md-warn',r.error));return}
    const frozen=Object.freeze(JSON.parse(JSON.stringify(r.payload)));fs.disabled=true;
    const box=el('div','md-confirm bg-confirm');box.setAttribute('role','group');box.setAttribute('aria-label',r.title);
    const ul=el('ul','bg-lines');for(const [k,v] of r.lines)ul.append(kv(k,v));
    box.append(el('strong',null,r.title),ul);for(const w of r.warn??[])box.append(el('p','md-warn',w));
    const cancel=btn('取消',()=>{fs.disabled=false;host.replaceChildren()}),ok=btn(r.ok??'确认提交',null,'primary');
    ok.onclick=async()=>{cancel.disabled=ok.disabled=true;ok.textContent='正在提交…';
      try{await send(frozen);host.replaceChildren()}
      catch(e){host.replaceChildren(el('p','md-warn',unsupported(e)?'当前后端版本不支持该操作':'提交失败：'+e.message))}
      finally{fs.disabled=false}};
    const acts=el('div','dlg-actions');acts.append(cancel,ok);box.append(acts);host.append(box);ok.focus();
  };
}
const form=(...kids)=>{const fs=el('fieldset','bg-form');fs.append(...kids);return fs};

// 后端分级预警（budget_snapshot.warnings / 每个池的 warnings）。message 已含定位，原文展示；
// 旧版后端无该字段或为空数组时返回 null，不留空块。级别同时用文字和颜色区分。
const hasWarnings=list=>Array.isArray(list);
const warnHas=(list,...codes)=>hasWarnings(list)&&list.some(w=>codes.includes(w?.code));
function alerts(list,{poolId}={}){
  if(!hasWarnings(list))return null;
  const items=list.filter(w=>w&&typeof w==='object'&&(w.message!=null||w.code!=null));if(!items.length)return null;
  const crit=w=>w.level==='critical',sorted=[...items.filter(crit),...items.filter(w=>!crit(w))];
  const nc=items.filter(crit).length,nw=items.length-nc,title=['用量预警',nc?`严重 ${nc} 项`:null,nw?`提醒 ${nw} 项`:null].filter(Boolean).join(' · ');
  const box=el('section','bg-alerts');box.setAttribute('aria-label',title);
  const ul=el('ul');
  for(const w of sorted){const c=crit(w),li=el('li','bg-alert '+(c?'critical':'warning'));
    li.append(el('strong','bg-lv',c?'严重':'提醒'),el('span','bg-msg',w.message??w.code));
    const loc=[w.task!=null?'任务 '+w.task:null,w.model!=null?'型号 '+w.model:null,w.requestId!=null?'请求号 '+w.requestId:null,
      w.poolId!=null&&w.poolId!==poolId?'池 '+w.poolId:null,w.window!=null?'周期 '+w.window:null].filter(Boolean);
    if(loc.length)li.append(el('small',null,loc.join(' · ')));
    ul.append(li)}
  box.append(el('strong','bg-alerts-title',title),ul);return box;
}
// 刷新/手动更新后返回的是当前共享池视图，无法据此确定本次操作是否实际写入或核销；只概括当前状态，提示核对下方列表。
function snapOutcome(r,refresh){
  const q=r?.pool??r??{},st=r?.status??q.status,head=(refresh?'刷新':'提交')+'完成，当前池状态：',tail='。请以下方最新快照时间与在途预留列表为准';
  if(r?.ok===false||r?.failed||q.failed||st==='failed'){
    const err=r?.error?'（'+(r.error.message??r.error)+'）':'';
    return head+'最近一次查询失败后尚无更新的有效快照'+(q.capturedAt!=null?'（可能已保存较旧的快照，仅供参考）':'')+'，额度按未知处理，不计入可用额'+err+tail;
  }
  if(r?.stale||q.stale||st==='stale')return head+'当前快照已过期，不计入可用额'+tail;
  if(st==='unknown')return head+'部分周期额度未知（可能因周期未采集、单位或数值缺失，或仍在途的预留与新周期、单位不匹配），不计入可用额；已结束的预留可能已有部分核销'+tail;
  if(st==='available'||st==='exhausted')return head+(st==='available'?'可用':'已用尽')+'（可能与此前读取的是同一快照）；完整有效快照的采集时间晚于预留结束时刻时，相应预留才可能核销'+tail;
  return head+'未明'+tail;
}

export function mountBudget({api,can,message,anchor}){
  if(!anchor)return null;
  // 能力集在首个状态返回后才就绪：面板先隐藏，sync() 时按 can 显示；旧版后端（两项都不支持）始终隐藏且不请求。
  let hasBudget=false,hasSubs=false,loaded=false;
  const panel=el('article','panel bg-panel');panel.hidden=true;const det=el('details','bg-details');det.id='budgetSubs';
  const sum=el('summary');sum.append(el('h2',null,'预算与订阅'),el('small','md-muted','派活前的费用上限与订阅额度'));det.append(sum);
  const legend=el('ul','bg-legend');
  for(const [k,v] of [['历史参考费用','上方用量表按价目推算，仅供参考，不参与预算'],['充值估算','已派活、账单未确认前的估算'],['实扣','已对账的真实扣费'],['订阅','按订阅池额度窗口计，不按金额']])legend.append(kv(k,v));
  det.append(legend);panel.append(det);anchor.after(panel);
  det.addEventListener('toggle',()=>{if(!det.open||loaded)return;hasBudget=can('budget_snapshot');hasSubs=can('subscription_list');
    if(!hasBudget&&!hasSubs){det.open=false;panel.hidden=true;return}
    loaded=true;if(hasBudget){initBudget();void loadBudget()}if(hasSubs){initSubs();void loadPools()}});

  // ───── 预算 ─────
  let scope='',gen=0,bseq=0,snap=null;
  const bStatus=el('p','md-status'),bBody=el('div','bg-body'),repo=input('项目绝对路径（留空 = 无项目默认域）');repo.id='budgetRepo';
  function initBudget(){
    const sec=el('section','bg-sec'),bar=el('div','bg-bar');bStatus.setAttribute('role','status');
    bar.append(repo,btn('读取',()=>{const v=repo.value.trim();
      if(v&&!/^([a-zA-Z]:[\\/]|\/|\\\\)/.test(v)){bStatus.textContent='请填写绝对路径，或留空使用默认域';return}
      scope=v;gen++;snap=null;bBody.replaceChildren();void loadBudget()}));
    sec.append(el('h3',null,'预算'),bar,bStatus,bBody);det.append(sec);
  }
  const scoped=p=>scope?{repoPath:scope,...p}:p;
  async function loadBudget(){
    const want=scope,n=++bseq;bStatus.textContent='正在读取 '+(want||'默认域')+'…';
    try{const r=await api('budget_snapshot',scoped({}));if(n!==bseq||want!==scope)return;snap=r;bStatus.textContent='读取于 '+fmtTime(Date.now());paintBudget()}
    catch(e){if(n!==bseq||want!==scope)return;snap=null;bStatus.textContent='';bBody.replaceChildren(emptyState('读取失败',unsupported(e)?'当前后端版本不支持预算':e.message))}
  }
  // 写入完成时若已切换域或有更新读取，丢弃响应，避免误写到当前视图。
  async function write(action,payload){
    const g=gen,s=scope;const r=await api(action,payload);
    if(g!==gen||s!==scope){message('已切换项目，本次结果未显示');return}
    ++bseq;snap=r;paintBudget();
  }
  function metric(name,value,note){const b=el('div');b.append(el('small',null,name),el('strong',null,value));if(note)b.append(el('small',null,note));return b}
  function paintBudget(){
    const s=snap;bBody.replaceChildren();if(!s)return;const B=s.basis;
    bBody.append(kv('域',el('code',null,s.project??(scope||'默认域'))),kv('状态',s.enabled?pill('已启用','ok'):pill('未启用')),
      kv('口径',label(BASES,B)),kv('策略',s.policy?label(MODES,s.policy.mode):'未设置'));
    {const a=alerts(s.warnings);if(a)bBody.append(a)}
    {const a=s.authorization,p=s.policy;
      if(a)bBody.append(kv('原授权硬上限',money(capTotal(a),B),el('small','md-muted',capNote(a,B))));
      if(p)bBody.append(kv('当前策略总额',money(capTotal(p),B),el('small','md-muted',capNote(p,B))));
      if(a||p){const e=effCap(a,p),tail=a?.mode==='elastic'&&e>a.limit?`；超出原授权常规额 ${money(a.limit,B)} 的部分仍按原授权机动条件，须说明理由`:'';
        bBody.append(kv('生效项目上限',money(e,B),el('small','md-muted',(a&&p?'取原授权与当前策略总额的较小值':'')+(a&&p?'；':'')+'另受全局上限及型号/任务限额约束'+tail)))}}
    if(!s.enabled)bBody.append(el('p','md-muted','该域未启用预算，派活不受预算拦截。'));
    else bBody.append(el('p','md-warn','已启用：每次派活须随请求提交请求号和可靠费用上界；账单未确认前一直保留预留，不会自动放款。'));
    const why=s.unknownCount?`${s.unknownCount} 笔状态未知`:s.unboundedCount?'有请求未给上界':s.incomparableCount?'存在其他口径的记录':s.enabled?'未设上限':'未接入';
    const reqs=s.requests??[],open=reqs.filter(r=>r.actual==null&&(r.inFlight||r.unknown||r.reserved>0||r.estimate!=null));
    const settledTxt=reqs.some(r=>r.actual!=null)?money(s.settled,B):'未接入账单';
    const noEst=open.filter(r=>r.estimate==null).length,partial=noEst>0&&noEst<open.length;
    const estTxt=open.length&&noEst===open.length?'未知':partial?'仅部分已知：'+money(s.estimated,B):money(s.estimated,B);
    const estNote=partial?`另有 ${noEst} 笔估算未知，未计入，实际可能更高`:open.length&&noEst===open.length?`${noEst} 笔均无估算`:null;
    const m=el('div','metrics bg-metrics');
    m.append(metric('实扣（已对账）',settledTxt),metric('充值估算（未出账）',estTxt,estNote),metric('在途预留',money(s.reserved,B)),
      metric('可用',s.available==null?'未知':money(s.available,B),s.available==null?why:null));
    if(s.flex)m.append(metric('机动额剩余',money(s.flex.remaining,B),'共 '+money(s.flex.limit,B)));
    bBody.append(m);
    if(s.unknownCount&&!warnHas(s.warnings,'receipt_unknown','budget_unknown'))bBody.append(el('p','md-warn',`${s.unknownCount} 笔请求费用未知，未计为零；请对账后再判断余额。`));
    if(s.global)bBody.append(kv('全局',label(BASES,s.global.basis)+' · 上限 '+money(s.global.limit,s.global.basis)+' · 已用 '+money(s.global.used,s.global.basis)+' · 可用 '+money(s.global.available,s.global.basis)));
    const denied=(s.history??[]).filter(h=>h.kind==='denied').slice(-5).reverse();
    if(denied.length){const ul=el('ul','bg-list');for(const h of denied)ul.append(el('li',null,`${fmtTime(h.at)} · ${h.reason?reason(h.reason):'未说明'}${h.requestId?' · '+h.requestId:''}${h.model?' · '+h.model:''}${h.warning?' · 提示：'+reason(h.warning):''}`));
      bBody.append(el('h4',null,'最近拒发'),ul)}
    const recHost=el('div');
    if(open.length){
      const ul=el('ul','bg-list');
      for(const r of open){const li=el('li','bg-req');
        li.append(el('code',null,r.requestId),el('span',null,[r.model,r.task].filter(Boolean).join(' · ')||'—'),
          el('small',null,'上界 '+money(r.bound,r.basis)+' · 估算 '+(r.estimate==null?'无':money(r.estimate,r.basis))+' · 预留 '+money(r.reserved,r.basis)),
          r.unknown?pill('未知','bad'):r.inFlight?pill('在途','run'):pill('待对账'));
        if(can('budget_reconcile'))li.append(btn('录入账单',()=>recHost.replaceChildren(reconcileForm(r))));
        ul.append(li)}
      bBody.append(el('h4',null,'未结请求'),ul,recHost);
    }
    if(can('budget_configure')){const d=el('details','bg-sub');d.append(el('summary',null,s.policy?'调整预算':'设置预算'),configForm(s));bBody.append(d)}
  }
  function reconcileForm(r){
    const src=select([['manual','手动录入'],['cc-switch','CC Switch 账单']]),bill=input('账单号'),amt=input('真实金额','number');amt.min='0';amt.step='any';
    if(r.basis!=='cc_usd')src.querySelector('option[value="cc-switch"]').disabled=true;
    const note=el('small','md-muted'),amtField=field('金额（'+label(BASES,r.basis)+'）',amt);
    const sync=()=>{const cc=src.value==='cc-switch';amtField.hidden=cc;
      note.textContent=cc?'仅限已核实对应这一次请求的账单号；金额由服务器从 CC Switch 账本读取。':'请录入账单上的真实扣费金额，不要填估算值。'};
    src.onchange=sync;sync();
    const host=el('div'),fs=form(el('strong',null,'对账：'+r.requestId),field('来源',src),note,field('账单号',bill),amtField);
    const check=staged(fs,host,()=>{
      const cc=src.value==='cc-switch',id=bill.value.trim(),a=num(amt.value);
      if(!id)return {error:'请填写账单号'};if(!cc&&!Number.isFinite(a))return {error:'请填写有效金额'};
      const b={requestId:r.requestId,kind:'actual',basis:r.basis,billId:id,source:cc?'cc-switch':'manual'};if(!cc)b.amount=a;
      return {title:'确认核销该请求',ok:'确认核销',payload:scoped({bill:b,acknowledged:true}),
        lines:[['域',scope||'默认域'],['请求号',r.requestId],['口径',label(BASES,r.basis)],['来源',cc?'CC Switch（服务器读金额）':'手动录入'],['账单号',id],['金额',cc?'由服务器读取':money(a,r.basis)]],
        warn:['核销后预留按实扣结算，不可撤回。']};
    },p=>write('budget_reconcile',p).then(()=>message('已核销 '+r.requestId)));
    fs.append(btn('检查并确认…',check,'primary'));const w=el('div','bg-sub');w.append(fs,host);return w;
  }
  function configForm(s){
    const p=s.policy??{},auth=s.authorization,lockBasis=Boolean(s.policy||s.global);
    const mode=select(MODES,p.mode??'elastic'),basis=select(BASES,p.basis??s.global?.basis??s.basis??'cc_usd');basis.disabled=lockBasis;
    const lim=input('常规额','number'),flex=input('机动额（另加）','number'),glob=input('留空不设','number');
    lim.value=p.limit??'';flex.value=p.flex??0;
    const pairs=o=>Object.entries(o??{}).map(([k,v])=>k+'='+v).join('\n'),models=el('textarea'),tasks=el('textarea');
    models.rows=tasks.rows=3;models.value=pairs(p.models);tasks.value=pairs(p.tasks);models.placeholder='型号=金额，每行一项';tasks.placeholder='任务=金额，每行一项';
    const re=input(null,'checkbox'),reL=el('label','bg-check');reL.append(re,' 重新授权：以本次数值替换授权硬上限（可上调）');
    const host=el('div'),fs=form(field('策略',mode),field('口径',basis,lockBasis?'原口径不可改':'首次设置后不可改'),field('常规额',lim),
      field('机动额',flex,'仅弹性策略使用，常规额之外另加'),field('型号限额',models),field('任务限额',tasks),field('全局上限（所有项目）',glob,s.global?'已设全局上限，留空则不变':null));
    if(auth)fs.append(reL);
    const check=staged(fs,host,()=>{
      const L=num(lim.value),elastic=mode.value==='elastic',F0=flex.value.trim()?num(flex.value):0,G=glob.value.trim()?num(glob.value):undefined;
      if(!Number.isFinite(L))return {error:'请填写有效常规额'};if(elastic&&!Number.isFinite(F0))return {error:'机动额无效'};if(G!==undefined&&!Number.isFinite(G))return {error:'全局上限无效'};
      const F=elastic?F0:0;
      const pm=parsePairs(models.value,'型号限额'),pt=parsePairs(tasks.value,'任务限额');if(pm.error||pt.error)return {error:pm.error||pt.error};
      const B=lockBasis?(p.basis??s.global?.basis):basis.value,policy={mode:mode.value,basis:B,limit:L,flex:F,models:pm.value,tasks:pt.value};
      if(G!==undefined)policy.globalLimit=G;const reauth=Boolean(auth&&re.checked),warn=[];
      // 全局上限另受约束：上调旧全局上限必须基于已有授权并显式重新授权。首次配置（无授权）不能借机上调。
      if(G!==undefined&&s.global&&!auth&&G>s.global.limit)return {error:`本项目尚无授权（首次配置），不能上调全局上限（现为 ${money(s.global.limit,s.global.basis)}）；请先留空或填写不高于现值的数额保存该项目，再勾选重新授权以上调`};
      if(G!==undefined&&s.global&&auth&&!reauth&&G>s.global.limit)return {error:`未勾选重新授权，不能上调全局上限（现为 ${money(s.global.limit,s.global.basis)}）；请勾选重新授权，或填写不高于现值的数额`};
      // 授权总额：仅首次授权或显式重新授权时采用拟设；否则用原授权自身的 mode/flex。
      const proposed=capTotal(policy),authT=!auth||reauth?proposed:capTotal(auth),eff=Math.min(authT,proposed);
      if(auth&&!reauth&&proposed>authT)warn.push(`未勾选重新授权：拟设策略总额 ${money(proposed,B)} 高于原授权硬上限 ${money(authT,B)}，生效项目上限取两者较小值 ${money(eff,B)}；如需上调请勾选重新授权。`);
      if(auth&&!reauth&&auth.mode==='elastic'&&eff>auth.limit)warn.push(`原授权为弹性：生效项目上限中超出原授权常规额 ${money(auth.limit,B)} 的部分，仍按原授权机动条件，派活须说明理由。`);
      warn.push('生效项目上限另受全局上限及型号/任务限额约束。');
      if(policy.mode==='observe')warn.push('仅观察：型号/任务分项超限只提示不拒发；原授权、项目总额和全局上限仍然生效，派活仍须提交请求号和可靠上界，否则会被拒发。');
      else warn.push('启用后，派活须提交请求号和可靠上界，否则会被拒发。');
      const payload=scoped({policy,acknowledged:true});if(reauth)payload.reauthorize=true;
      return {title:'确认预算设置',ok:reauth?'确认并重新授权':'确认保存',payload,warn,
        lines:[['域',scope||'默认域'],['策略',label(MODES,policy.mode)],['口径',label(BASES,B)],['常规额',money(L,B)],['机动额',elastic?money(F,B):'不适用（非弹性策略，提交 0）'],
          ['型号/任务限额',`${Object.keys(pm.value).length} / ${Object.keys(pt.value).length} 项`],['全局上限',G===undefined?'不变'+(s.global?'（'+money(s.global.limit,s.global.basis)+'）':''):money(G,B)],
          ['原授权硬上限',!auth?'无：首次设置，本次拟设策略总额即为授权硬上限':reauth?money(capTotal(auth),B)+'（'+capNote(auth,B)+'）→ 重新授权为 '+money(proposed,B):money(authT,B)+'（'+capNote(auth,B)+'，沿用，不扩大）'],
          ['拟设策略总额',money(proposed,B)+'（'+capNote(policy,B)+'）'],
          ['生效项目上限',money(eff,B)+(auth&&!reauth?'（原授权与拟设策略总额取较小值）':'')]]};
    },pl=>write('budget_configure',pl).then(()=>message('预算设置已保存')));
    fs.append(btn('检查并确认…',check,'primary'));const w=el('div');w.append(fs,host);return w;
  }

  // ───── 订阅池 ─────
  let pseq=0;const sStatus=el('p','md-status'),sList=el('div','bg-pools');
  function initSubs(){
    const sec=el('section','bg-sec');sStatus.setAttribute('role','status');
    sec.append(el('h3',null,'订阅池'),el('p','md-muted','登记订阅池只用于额度记账和派活前检查，不会自动切换账号或渠道。查询失败后尚无更新的有效快照、快照过期或部分周期未知时，均不计入可用额。已结束的预留仅在采集时间晚于其结束时刻的完整有效快照出现后才可能核销；部分周期未知时也可能已有部分预留核销，请以快照时间与预留列表为准。'),
      btn('重新读取',()=>void loadPools()),sStatus,sList);
    if(can('subscription_save')){const d=el('details','bg-sub');d.append(el('summary',null,'登记订阅池'),poolForm());sec.append(d)}
    det.append(sec);
  }
  async function loadPools(){
    const n=++pseq;sStatus.textContent='正在读取订阅池…';
    try{const r=await api('subscription_list',{});if(n!==pseq)return;
      const seen=new Set(),pools=(r?.pools??[]).filter(p=>p&&!seen.has(p.id)&&seen.add(p.id));
      sStatus.textContent='读取于 '+fmtTime(Date.now());sList.replaceChildren(...(pools.length?pools.map(poolCard):[emptyState('尚未登记订阅池')]));
    }catch(e){if(n===pseq){sStatus.textContent='';sList.replaceChildren(emptyState('读取失败',unsupported(e)?'当前后端版本不支持订阅池':e.message))}}
  }
  const poolWrite=async(action,payload,done)=>{const r=await api(action,payload);message(typeof done==='function'?done(r):done);await loadPools()};
  // 刷新返回的是当前池视图（查询失败时后端不抛错，返回 failed），只概括状态，不断言本次写入或核销结果。
  const refreshWrite=payload=>poolWrite('subscription_refresh',payload,r=>snapOutcome(r,true));
  function poolCard(p){
    const bad=p.stale||p.failed,card=el('div','bg-pool'),[st,tone]=POOL_STATUS[bad?'unknown':p.status]??POOL_STATUS.unknown;
    const head=el('div','bg-pool-head');head.append(el('strong',null,`${p.provider} · ${p.plan}`),el('small','md-muted',`${p.account} · ${p.scope}`),pill(st,tone));
    if(p.stale)head.append(pill('快照已过期','bad'));if(p.failed)head.append(pill('查询失败','bad'));
    card.append(head);{const a=alerts(p.warnings,{poolId:p.id});if(a)card.append(a)}
    card.append(kv('池 ID',el('code',null,p.id??'—'),el('small','md-muted','自定义查询 quotaSources 以此 ID 配置')),kv('渠道',(p.channels??[]).map(c=>label(CHANNELS,c)).join('、')||'—'),kv('快照',p.capturedAt?fmtTime(p.capturedAt)+' · '+(p.source?SOURCES[p.source]??p.source:'未知来源'):'尚无快照'));
    if(bad&&!warnHas(p.warnings,'query_failed','snapshot_stale'))card.append(el('p','md-warn',p.failed?'查询失败：上次快照仅供参考，不用作可用额。':'快照已过期：仅保留展示，不用作可用额。'));
    const ws=p.windows??[];
    // 仅「未过期、未失败、池状态为 available 且无漏采周期」时周期值才可标可用；否则整池不可派发，正数只作参考。
    const blocked=!bad&&(p.status!=='available'||ws.some(w=>w?.missing));
    if(blocked)card.append(el('p','md-warn','当前不可派发：'+(p.status==='exhausted'?'池已耗尽':!p.status?'池状态缺失':ws.some(w=>w?.missing)?'池状态未知（有周期未采集）':'池状态未知')+'，下列周期数值仅供参考，不计入可用额。'));
    const avail=w=>bad?'可用 不计入':blocked&&Number(w.available)>0?'参考 '+w.available:'可用 '+(w.available??'未知');
    if(ws.length){const ul=el('ul','bg-list');for(const w of ws)ul.append(el('li',null,
      `${w.name}：${w.missing?'最新快照未采集此周期 · ':''}${w.direction==='remaining'?'剩余':'已用'} ${w.value??'未知'}${w.limit!=null?' / '+w.limit:''} ${w.unit??''} · 剩余 ${w.remaining??'未知'} · 在途 ${w.reserved??'未知'} · ${avail(w)} · 重置 ${w.resetAt?fmtTime(w.resetAt):'未提供'}`));card.append(ul)}
    const holds=Array.isArray(p.holds)?p.holds:[];
    if(holds.length&&can('subscription_finish')){
      const host=el('div');card.append(el('h4',null,'在途预留'));
      for(const h of holds){const rid=typeof h==='string'?h:h?.requestId;if(!rid)continue;const fs=form(el('code',null,rid));
        if(h?.finishedAt!=null){fs.append(pill('已结束，待核销'),el('small','md-muted','结束于 '+fmtTime(h.finishedAt)+'；仍计入在途；采集时间晚于此刻的完整有效快照出现后才可能核销'));card.append(fs);continue}
        fs.append(btn('结束预留…',staged(fs,host,()=>({title:'确认结束遗留预留',ok:'确认结束',payload:{id:p.id,requestId:rid,acknowledged:true},
          lines:[...poolLines(p),['请求号',rid]],warn:['仅在核实该任务已结束后使用。','结束预留不会立即释放额度：该预留仍计入在途，直到之后录入采集时间晚于结束时刻、覆盖全部适用周期及单位且未过期的完整有效快照，才可能核销；过期或查询失败的快照不计入可用额。']}),
          pl=>poolWrite('subscription_finish',pl,r=>'已提交结束'+(r?.finishedAt!=null?'（'+fmtTime(r.finishedAt)+'）':'')+'：采集时间晚于结束时刻的完整有效快照出现后才可能核销，请查看下方预留列表'))));card.append(fs)}
      card.append(host);
    }
    if(can('subscription_refresh')){
      const host=el('div'),fs=form();
      for(const [m,t,ok] of [['builtin','刷新（内置）',p.builtinSupported],['custom','刷新（自定义接口）',p.customConfigured]]){
        const b=btn(t,staged(fs,host,()=>({title:'确认手动刷新额度',ok:'确认刷新',payload:{id:p.id,method:m,acknowledged:true},lines:[...poolLines(p),['方式',t]]}),
          pl=>refreshWrite(pl)));b.disabled=!ok;fs.append(b)}
      if(!p.customConfigured)fs.append(el('small','md-muted','自定义接口需在本机配置 quotaSources，此处不接收凭据。'));
      card.append(fs,host);
    }
    if(can('subscription_update')){const d=el('details','bg-sub');d.append(el('summary',null,'手动更新快照'));d.addEventListener('toggle',()=>{if(!d.open)return;while(d.children.length>1)d.lastChild.remove();d.append(snapshotForm(p))});card.append(d)}
    return card;
  }
  function snapshotForm(p){
    // 只预填窗口名/单位/方向/上限/重置时间；采集时间与实测数值每次打开、每次成功后都清空，须用户按本次实际采集手动填写，不自动取此刻。
    const at=input(null,'datetime-local');at.step='1';at.required=true;const rows=el('div','bg-windows');
    const prevAt=p.capturedAt!=null?new Date(p.capturedAt).getTime():NaN,sec=t=>localInput(t,true).replace('T',' ');
    const addRow=(w={})=>{const r=el('div','bg-wrow'),name=input('窗口名，如 5小时'),unit=input('单位'),dir=select([['used','已用'],['remaining','剩余']],w.direction??'used'),
      val=input('本次实测数值（必填）','number'),lim=input('上限','number'),reset=input(null,'datetime-local');reset.step='1';
      const rt=w.resetAt!=null?new Date(w.resetAt).getTime():NaN;
      name.value=w.name??'';unit.value=w.unit??'';val.value='';lim.value=w.limit??'';if(Number.isFinite(rt))reset.value=localInput(rt,true);
      reset.title='重置时间（可空，精确到秒）';r.clear=()=>{val.value=''};
      r.read=()=>({name:name.value.trim(),unit:unit.value.trim(),direction:dir.value,value:val.value.trim()?num(val.value):NaN,
        limit:lim.value.trim()?num(lim.value):null,resetAt:reset.value?new Date(reset.value).getTime():null});
      r.append(name,unit,dir,val,lim,reset,btn('移除',()=>r.remove()));
      if(Number.isFinite(rt)&&rt<=Date.now())r.append(el('small','md-warn','原重置时间已过，请按本次采集核对或清空'));
      rows.append(r)};
    for(const w of p.windows??[])addRow(w);if(!rows.children.length)addRow();
    const clear=()=>{at.value='';for(const r of rows.children)r.clear?.()};
    const host=el('div'),fs=form(field('采集时间',at,'必填：本次实际采集时间（可精确到秒）'+(Number.isFinite(prevAt)?'，须晚于已有快照 '+sec(prevAt):'')),rows,btn('添加窗口',()=>addRow()));
    fs.append(btn('检查并确认…',staged(fs,host,()=>{
      if(!at.value)return {error:'请手动填写本次实际采集时间'};
      const t=new Date(at.value).getTime();if(!Number.isFinite(t))return {error:'采集时间无效'};
      if(t>Date.now())return {error:'采集时间不能晚于现在'};
      if(Number.isFinite(prevAt)&&t<=prevAt)return {error:`采集时间须晚于已有快照采集时间 ${sec(prevAt)}`};
      const ws=[...rows.children].map(r=>r.read());if(!ws.length)return {error:'至少填写一个窗口'};
      for(const w of ws){if(!w.name)return {error:'每个窗口须有名称'};if(!Number.isFinite(w.value))return {error:`窗口「${w.name}」须填写本次实测数值（不可留空）`};
        if(w.limit!==null&&!Number.isFinite(w.limit))return {error:`窗口「${w.name}」上限无效`};
        if(!w.unit)return {error:`窗口「${w.name}」须填写单位`};if(w.direction==='used'&&w.limit===null)return {error:`窗口「${w.name}」按已用填写时须提供上限`};
        if(w.resetAt!==null&&!Number.isFinite(w.resetAt))return {error:`窗口「${w.name}」重置时间无效`}}
      const warn=['确认后以本快照替换旧快照；本次未填写的原有周期会标为未知。只有采集时间晚于预留结束时刻、覆盖全部适用周期及单位且未过期的完整有效快照，才可能核销已结束的在途预留，提交后请以下方快照时间与预留列表为准；请确认采集时间与各窗口数值均为本次实际采集所得。'];
      for(const w of ws)if(w.resetAt!==null&&w.resetAt<=t)warn.push(`窗口「${w.name}」重置时间 ${sec(w.resetAt)} 不晚于采集时间，已过期，请核对。`);
      return {title:'确认覆盖快照',ok:'确认更新',payload:{id:p.id,acknowledged:true,snapshot:{capturedAt:t,windows:ws}},warn,
        lines:[...poolLines(p),['采集时间',sec(t)+'（手动填写）'],['原快照时间',Number.isFinite(prevAt)?sec(prevAt):'无'],...ws.map(w=>[w.name,`${w.direction==='used'?'已用':'剩余'} ${w.value}${w.limit!=null?' / '+w.limit:''} ${w.unit} · 重置 ${w.resetAt!==null?sec(w.resetAt):'未提供'}`])]};
    },pl=>poolWrite('subscription_update',pl,r=>snapOutcome(r,false)).then(clear)),'primary'));
    const w=el('div');w.append(fs,host);return w;
  }
  function poolForm(){
    const prov=input('如 opencode / google / codex'),acct=input('账户标识，不要填凭据'),plan=input('真实套餐，如 OpenCode Go / Google AI Pro'),sc=input('范围，如 local'),ttl=input('分钟','number');ttl.value='30';
    const boxes=CHANNELS.map(([k,t])=>{const c=input(null,'checkbox');c.value=k;const l=el('label','bg-check');l.append(c,' '+t);l.box=c;return l});
    const ch=el('div','bg-chans');ch.append(...boxes);
    const tpl=btn('套用 Codex 内置模板',()=>{prov.value='codex';acct.value='current';sc.value='local';for(const l of boxes)l.box.checked=l.box.value==='codex';plan.focus()});
    const host=el('div'),fs=form(tpl,field('供应商',prov),field('账户',acct),field('套餐',plan),field('范围',sc),field('渠道',ch),field('快照有效期',ttl,'超过后视为过期，不计入可用额'));
    fs.append(btn('检查并确认…',staged(fs,host,()=>{
      const pool={provider:prov.value.trim(),account:acct.value.trim(),plan:plan.value.trim(),scope:sc.value.trim(),channels:boxes.filter(l=>l.box.checked).map(l=>l.box.value),ttlMs:Math.round(num(ttl.value)*60000)};
      if(!pool.provider||!pool.account||!pool.plan||!pool.scope)return {error:'请填写供应商、账户、套餐和范围'};
      if(!pool.channels.length)return {error:'至少选择一个渠道'};if(!(pool.ttlMs>0))return {error:'有效期须大于 0'};
      return {title:'确认登记订阅池',ok:'确认登记',payload:{pool,acknowledged:true},warn:['登记不会自动切换账号或渠道；保存后请手动更新或刷新快照。'],
        lines:[['供应商',pool.provider],['账户',pool.account],['套餐',pool.plan],['范围',pool.scope],['渠道',pool.channels.map(c=>label(CHANNELS,c)).join('、')],['有效期',ttl.value.trim()+' 分钟']]};
    },pl=>poolWrite('subscription_save',pl,'订阅池已登记')),'primary'));
    const w=el('div');w.append(fs,host);return w;
  }
  return {open(path){
    scope=path||'';repo.value=scope;gen++;snap=null;bBody.replaceChildren();
    det.open=true;det.scrollIntoView({block:'start'});
    if(loaded){if(hasBudget)void loadBudget();if(hasSubs)void loadPools()}
  },sync(){if(!loaded)panel.hidden=!(can('budget_snapshot')||can('subscription_list'))},reload(){if(!loaded)return;if(hasBudget)void loadBudget();if(hasSubs)void loadPools()}};
}
