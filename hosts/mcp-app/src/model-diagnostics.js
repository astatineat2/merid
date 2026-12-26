// 模型诊断：独立对话框，只读诊断 + 手动单项测试 + 手动导入供应商目录。DOM 仅用 textContent。
import {fmtTime,fmtDuration,emptyState} from './ui.js';

const AGENTS=[['codex','Codex'],['claude','Claude'],['dsh','DSH'],['gemini','Antigravity']];
const SOURCE_LABEL={provider:'供应商导入',cli:'CLI',cache:'本地缓存',custom:'自定义',config:'配置',builtin:'内置',catalog:'价格参考',observed:'调用记录',live:'旧目录'};
const CALL_STATUS={success:['成功','ok'],failure:['失败','bad'],unknown:['未知','muted']};
const CALL_SOURCE={ledger:'调用账本','cc-switch':'CC Switch'};
const PROBE_STATUS={match:['型号一致','ok'],mismatch:['型号不符','bad'],unknown:['无法确认','muted'],failure:['测试失败','bad']};
const MAX_IMPORT=500,MAX_LIST=200,CLI_STALE_MS=24*3600*1000,PROBE_TTL_MS=30*60*1000;
const LOCAL_HIDDEN=new Set(['provider','observed']);   // 供应商与调用记录在各自字段显示，不算本机目录
// 与 core/model-diagnostics.mjs safeId + core/model-discovery.mjs isSafeModelId（含 redactor 规则）对齐。
const ID_RE=/^[a-zA-Z0-9][a-zA-Z0-9._:+/-]{0,79}$/;
const URL_RE=/:\/\/|^www\.|\.(com|net|org|io|ai|cn)(\/|$)/i;
const KEY_RES=[
  /^(ak|pk|rk)-|bearer|[a-z0-9_]{32,}/i,                                    // safeId
  /\b(?:sk-[\w-]+|ghp_\w+)/,                                                // redact()
  /^[\w.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|credential|private[_-]?key)\s*:\s*[^\r\n#]/i,
  /^(?:sk-|ghp_|gho_|glpat-|AIza|xox[baprs]-|eyJ[A-Za-z0-9_-]+\.)/i,        // isSafeModelId 前缀
  /api[_-]?key|secret|password|access[_-]?token/i,
];
const looksLikeKey=id=>KEY_RES.some(r=>r.test(id));
// 后端或异常文本中可能夹带长串密钥样式内容，显示前打码。
const redact=s=>String(s??'').replace(/\b(sk|ak|pk|rk)-[A-Za-z0-9_-]{4,}/gi,'[已隐藏]').replace(/[A-Za-z0-9_\-+/=]{24,}/g,'[已隐藏]');
const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined&&text!==null)e.textContent=String(text);return e};
const pill=(text,tone='muted')=>el('span','pill '+tone,text);
const unsupported=(e)=>/unknown (console )?action|unsupported action|未知操作/i.test(String(e?.message??e));

/** 校验导入行（与后端一致）；返回 {ids} 或 {error}。错误只给行号，不回显内容，避免泄露疑似密钥。 */
export function parseProviderIds(text){
  const lines=String(text??'').split(/\r?\n/);
  const seen=new Set();
  for(let i=0;i<lines.length;i++){
    const id=lines[i].trim();
    if(!id||seen.has(id))continue;
    if(URL_RE.test(id))return {error:`第 ${i+1} 行疑似网址，已拒绝`};
    if(looksLikeKey(id))return {error:`第 ${i+1} 行疑似密钥，已拒绝（内容不予显示）`};
    if(!ID_RE.test(id))return {error:`第 ${i+1} 行型号 ID 不合规：须以字母或数字开头，仅含字母、数字及 . _ : + / -，最长 80 个字符`};
    seen.add(id);
    if(seen.size>MAX_IMPORT)return {error:`最多 ${MAX_IMPORT} 个型号`};
  }
  if(!seen.size)return {error:'请至少填写一个型号 ID'};
  return {ids:[...seen]};
}

const localInput=t=>{const d=new Date(t-new Date(t).getTimezoneOffset()*60000);return d.toISOString().slice(0,16)};
const rank=e=>(e.lastProbe?2:0)+(e.lastCall?1:0);

export function mountModelDiagnostics({api,can,message}){
  const anchor=document.getElementById('refreshModelsBtn');
  if(!anchor)return null;
  const openBtn=el('button',null,'模型诊断');
  openBtn.type='button';openBtn.id='modelDiagBtn';openBtn.setAttribute('aria-haspopup','dialog');
  openBtn.title='查看各型号的来源、最近调用与单项测试结果';
  const group=el('div','md-head-actions');
  anchor.replaceWith(group);group.append(anchor,openBtn);

  const dlg=el('dialog','md-dialog');dlg.id='modelDiagDialog';dlg.setAttribute('aria-labelledby','modelDiagTitle');
  const head=el('div','md-top');
  const title=el('h3',null,'模型诊断');title.id='modelDiagTitle';
  const closeBtn=el('button','ghost md-close','×');closeBtn.type='button';closeBtn.setAttribute('aria-label','关闭模型诊断');
  head.append(title,closeBtn);
  const agentSel=el('select');agentSel.id='modelDiagAgent';agentSel.setAttribute('aria-label','选择代理');
  for(const [v,t] of AGENTS){const o=el('option',null,t);o.value=v;agentSel.append(o)}
  const search=el('input');search.type='search';search.id='modelDiagSearch';search.placeholder='搜索型号';search.setAttribute('aria-label','搜索型号');search.autocomplete='off';
  const reloadBtn=el('button','ghost','重读');reloadBtn.type='button';reloadBtn.id='modelDiagReload';
  const bar=el('div','md-bar');bar.append(agentSel,search,reloadBtn);
  const status=el('p','md-status');status.id='modelDiagStatus';status.setAttribute('role','status');status.setAttribute('aria-live','polite');
  const summary=el('div','md-summary');summary.id='modelDiagSummary';
  const body=el('div','md-body');
  const list=el('ul','md-list');list.id='modelDiagList';list.setAttribute('aria-label','型号列表');
  const detail=el('section','md-detail');detail.id='modelDiagDetail';detail.setAttribute('aria-live','polite');detail.tabIndex=-1;
  body.append(list,detail);
  const imp=buildImport();
  dlg.append(head,bar,status,summary,body,imp.root);
  document.body.append(dlg);

  let agent='codex',data=null,selected=null,seq=0,loading=false;
  let confirming=null,probing=null;            // probing: "agent\u0000id" 正在测试
  const probeResults=new Map();                // key -> {probe,saved}

  const keyOf=(a,id)=>a+'\u0000'+id;
  function setStatus(text,warn=false){status.textContent=text;status.classList.toggle('warn',warn)}

  async function load(){
    if(!can('model_diagnostics')){data=null;paint();setStatus('当前经纬后端版本不支持模型诊断，请升级后重试。',true);return}
    const n=++seq,want=agent;loading=true;reloadBtn.disabled=true;setStatus('正在读取诊断…');
    try{
      const res=await api('model_diagnostics',{agent:want});
      if(n!==seq||want!==agent)return;          // 已切换代理或有更新的请求
      data=res&&Array.isArray(res.entries)?res:{entries:[],errors:['诊断返回格式无法识别']};
      setStatus(data.refreshedAt?'诊断读取于 '+fmtTime(data.refreshedAt):'');
    }catch(e){
      if(n!==seq||want!==agent)return;
      data=null;setStatus(unsupported(e)?'当前经纬后端版本不支持模型诊断，请升级后重试。':'读取失败：'+e.message,true);
    }finally{if(n===seq){loading=false;reloadBtn.disabled=false}}
    paint();
  }

  function sortedEntries(){
    const q=search.value.trim().toLowerCase();
    return (data?.entries??[]).filter(e=>!q||String(e.id).toLowerCase().includes(q))
      .sort((a,b)=>rank(b)-rank(a)||String(a.id).localeCompare(String(b.id)));
  }
  // 列表只渲染前 MAX_LIST 项；选中、详情、测试都以可见项为准，避免清空搜索后选中项落在截断之外。
  const visibleEntries=()=>sortedEntries().slice(0,MAX_LIST);

  function paint(){paintSummary();paintList();paintDetail();imp.sync()}

  function paintSummary(){
    summary.replaceChildren();
    if(!data)return;
    const p=data.provider;
    const prov=el('div','md-kv');prov.append(el('span','md-k','供应商快照'));
    if(!p)prov.append(pill('未接入'));
    else{prov.append(el('span',null,`${p.count??0} 个型号 · 采集于 ${fmtTime(p.capturedAt)}`));if(p.stale)prov.append(pill('已过期','bad'))}
    summary.append(prov);
    if(agent==='codex'){                        // 仅 Codex 有可靠的 CLI 成功记录
      const at=Number(data.cliAt);
      const cli=el('div','md-kv');cli.append(el('span','md-k','CLI 最近成功'));
      if(!data.cliAt||!Number.isFinite(at))cli.append(el('span',null,'暂无记录'));
      else{cli.append(el('span',null,fmtTime(at)));if(Date.now()-at>CLI_STALE_MS)cli.append(pill('已过期（超过 24 小时）','bad'))}
      summary.append(cli);
    }
    const errs=(data.errors??[]).filter(Boolean);
    if(errs.length){const ul=el('ul','md-errors');ul.setAttribute('aria-label','诊断警告');for(const x of errs)ul.append(el('li',null,redact(x)));summary.append(ul)}
  }

  // 本次测试结果与后端记录取较新者；后端记录会携带最新的 stale 标记。
  function effectiveProbe(e){
    const local=probeResults.get(keyOf(agent,e.id));
    const fresh=local?.probe&&!(e.lastProbe&&Number(e.lastProbe.checkedAt)>=Number(local.probe.checkedAt))?local:null;
    const raw=fresh?.probe??e.lastProbe??null;
    // 无论是否已保存，渲染时都按 checkedAt 重算 30 分钟有效期；后端已标 stale 的保持过期。
    const at=Number(raw?.checkedAt);
    const pr=raw&&{...raw,stale:raw.stale===true||!Number.isFinite(at)||Date.now()-at>PROBE_TTL_MS};
    return {local,fresh,pr};
  }

  function paintList(){
    list.replaceChildren();
    if(!data)return;
    const rows=sortedEntries(),shown=rows.slice(0,MAX_LIST);
    if(!rows.length){selected=null;confirming=null;list.append(el('li','md-none',search.value.trim()?'没有匹配的型号':'暂无型号'));return}
    if(!selected||!shown.some(e=>e.id===selected)){selected=shown[0].id;confirming=null}
    for(const e of shown){
      const li=el('li');const b=el('button','md-item');b.type='button';
      b.setAttribute('aria-pressed',String(e.id===selected));b.dataset.model=e.id;
      b.append(el('span','md-id',e.id));
      const {pr}=effectiveProbe(e);
      const tag=pr?(PROBE_STATUS[pr.status]?.[0]??'已测')+(pr.stale?' · 已过期':''):e.lastCall?'有调用':'';
      if(tag)b.append(el('small',pr?.stale?'md-stale':null,tag));
      b.onclick=()=>{selected=e.id;confirming=null;paintList();paintDetail()};
      li.append(b);list.append(li);
    }
    if(rows.length>MAX_LIST)list.append(el('li','md-none',`仅显示前 ${MAX_LIST} 个，请搜索缩小范围`));
  }

  function row(k,...v){const d=el('div','md-kv');d.append(el('span','md-k',k),...v);return d}
  function observedNode(req,obs){
    if(!obs)return pill('未回传');
    if(req&&obs!==req){const s=el('span','md-diff');s.append(el('code',null,obs),pill('与请求不同','bad'));return s}
    return el('code',null,obs);
  }

  function paintDetail(){
    detail.replaceChildren();
    if(!data){if(!loading)detail.append(emptyState('暂无诊断数据'));return}
    // 只展示当前列表可见的选中项；搜索无匹配时不保留旧选择，避免测试到不可见的型号。
    const e=selected?visibleEntries().find(x=>x.id===selected):null;
    if(!e){detail.append(emptyState(search.value.trim()?'没有匹配的型号，无法测试':'请选择一个型号'));return}
    detail.append(el('h4','md-model',e.id));
    const srcs=(e.sources??[]);
    const localSrcs=srcs.filter(s=>!LOCAL_HIDDEN.has(s));
    const chips=el('span','md-chips');for(const s of localSrcs)chips.append(pill(SOURCE_LABEL[s]??s));
    detail.append(row('本机目录',localSrcs.length?chips:pill('无来源')));
    const p=data.provider;
    detail.append(row('供应商目录',!p?pill('未接入'):p.stale?pill('快照已过期，不作依据','bad'):srcs.includes('provider')?el('span',null,'已列出（仅对照，不代表可用）'):el('span',null,'未列出')));

    const c=e.lastCall;
    const call=el('div','md-block');call.append(el('h5',null,'最近 30 天调用'));
    if(!c)call.append(el('p','md-muted','无调用记录'));
    else{
      const [t,tone]=CALL_STATUS[c.status]??CALL_STATUS.unknown;
      call.append(row('状态',pill(t,tone),el('small','md-muted',CALL_SOURCE[c.source]??c.source??'')),row('时间',el('span',null,fmtTime(c.at))),
        row('请求型号',c.requestedModel?el('code',null,c.requestedModel):pill('未记录')),row('实际型号',observedNode(c.requestedModel,c.observedModel)));
    }
    detail.append(call);

    const {local,fresh,pr}=effectiveProbe(e);
    const probe=el('div','md-block');probe.append(el('h5',null,'单项测试'));
    if(local?.error)probe.append(el('p','md-warn','测试请求未完成（未自动重试）：'+redact(local.error)));
    if(!pr)probe.append(el('p','md-muted','尚未测试'));
    else{
      const [t,tone]=PROBE_STATUS[pr.status]??PROBE_STATUS.unknown;
      const st=el('span','md-chips');st.append(pill(t,tone));if(pr.stale)st.append(pill('结果已过期','bad'));
      probe.append(row('结果',st),row('测试时间',el('span',null,fmtTime(pr.checkedAt))),
        row('请求型号',el('code',null,pr.requestedModel??e.id)),row('实际型号',observedNode(pr.requestedModel??e.id,pr.observedModel)));
      if(pr.latencyMs!=null)probe.append(row('耗时',el('span',null,fmtDuration(pr.latencyMs))));
      if(pr.reason)probe.append(row('说明',el('span',null,redact(pr.reason))));
      if(pr.status!=='match')probe.append(el('p','md-warn',pr.status==='mismatch'?'实际回传型号与请求不同，不能据此认定该型号可用。':'本次测试未能确认型号，不能据此认定该型号可用。'));
      else if(pr.stale)probe.append(el('p','md-warn','该结果已过期，仅供参考，不代表当前仍可用。'));
      if(fresh&&fresh.saved===false)probe.append(el('p','md-warn','本次结果未能保存，关闭后可能不再显示。'));
    }
    probe.append(probeControls(e));
    detail.append(probe);
  }

  function probeControls(e){
    const wrap=el('div','md-probe');
    if(!e.canProbe){wrap.append(el('p','md-muted','该型号不支持单项测试'));return wrap}
    if(!can('model_probe')){wrap.append(el('p','md-muted','当前后端版本不支持单项测试'));return wrap}
    const k=keyOf(agent,e.id);
    if(probing){const b=el('button',null,probing===k?'正在测试…':'另一项测试进行中');b.type='button';b.disabled=true;wrap.append(b);return wrap}
    if(confirming!==k){
      const b=el('button',null,'测试该型号');b.type='button';b.id='modelDiagProbe';
      b.onclick=()=>{confirming=k;paintDetail();detail.querySelector('#modelDiagProbeConfirm')?.focus()};
      wrap.append(b);return wrap;
    }
    const box=el('div','md-confirm');box.setAttribute('role','group');box.setAttribute('aria-label','确认单项测试');
    const who=el('p');who.append('代理 ',el('strong',null,agent),' · 型号 ',el('code',null,e.id));
    box.append(who,el('p',null,'预计发起 1 次测试，可能消耗订阅额度或按量扣费，金额未知，以账单为准。'));
    const acts=el('div','dlg-actions');
    const cancel=el('button','ghost','取消');cancel.type='button';cancel.id='modelDiagProbeCancel';
    cancel.onclick=()=>{confirming=null;paintDetail();detail.querySelector('#modelDiagProbe')?.focus()};
    const ok=el('button','primary','确认测试');ok.type='button';ok.id='modelDiagProbeConfirm';
    ok.onclick=()=>runProbe(agent,e.id);
    acts.append(cancel,ok);box.append(acts);wrap.append(box);return wrap;
  }

  async function runProbe(a,id){
    const k=keyOf(a,id);
    if(probing)return;                          // 防重复
    // 发送前再次核对：弹窗仍打开、代理未切换、型号仍是当前可见的选中项且已确认。
    const e=data?visibleEntries().find(x=>x.id===id):null;
    if(!dlg.open||a!==agent||id!==selected||confirming!==k||!e||!e.canProbe||!can('model_probe')){confirming=null;paintDetail();return}
    probing=k;confirming=null;paintDetail();
    try{
      const res=await api('model_probe',{agent:a,model:id,acknowledged:true});
      if(!res?.probe)throw Error('测试返回格式无法识别');
      probeResults.set(k,{probe:res.probe,saved:res.saved});
      if(res.saved===false)message('测试已完成，但结果未能保存',true);
    }catch(e){
      probeResults.set(k,{error:unsupported(e)?'当前后端版本不支持单项测试':e.message});
    }finally{probing=null}
    if(a===agent&&probeResults.get(k)?.saved)await load();else paint();   // 不自动重试
  }

  function buildImport(){
    const root=el('details','md-import');root.id='modelDiagImport';
    root.append(el('summary',null,'导入供应商目录'));
    const note=el('p','md-muted','仅用于对照，不代表可用；提交会覆盖该代理的上一份快照。每行一个型号 ID，最多 500 个，不可含密钥或网址。');
    const timeLbl=el('label','md-field','采集时间');const time=el('input');time.type='datetime-local';time.id='modelDiagImportTime';timeLbl.append(time);
    const idsLbl=el('label','md-field','型号 ID');const ids=el('textarea');ids.id='modelDiagImportIds';ids.rows=5;ids.spellcheck=false;ids.autocomplete='off';idsLbl.append(ids);
    const err=el('p','md-warn');err.setAttribute('role','alert');
    const submit=el('button','primary','覆盖导入');submit.type='button';submit.id='modelDiagImportSubmit';
    const acts=el('div','dlg-actions');acts.append(submit);
    root.append(note,timeLbl,idsLbl,err,acts);
    let busy=false;
    const drafts=new Map();                     // agent -> {ids,time,err}，切换代理时各自保留，不串用
    root.addEventListener('toggle',()=>{if(root.open&&!time.value)time.value=localInput(Date.now())});
    submit.onclick=async()=>{
      if(busy)return;err.textContent='';
      const parsed=parseProviderIds(ids.value);
      if(parsed.error){err.textContent=parsed.error;ids.focus();return}
      const at=time.value?new Date(time.value).getTime():NaN;
      if(!Number.isFinite(at)||at>Date.now()){err.textContent='请填写有效的采集时间（不能晚于现在）';time.focus();return}
      const a=agent,sent=ids.value;busy=true;submit.disabled=true;submit.textContent='正在导入…';
      try{
        await api('model_provider_import',{agent:a,modelIds:parsed.ids,capturedAt:at});
        message(`已导入 ${parsed.ids.length} 个型号到 ${a} 的供应商快照`);
        // 只清空本次提交的那个代理的草稿，且仅当草稿未被再次修改。
        if(a===agent){if(ids.value===sent)ids.value=''}
        else{const d=drafts.get(a);if(d&&d.ids===sent)d.ids=''}
        if(a===agent&&dlg.open)await load();
      }catch(e){
        const text=unsupported(e)?'当前后端版本不支持导入供应商目录':'导入失败：'+redact(e.message);
        if(a===agent)err.textContent=text;else{const d=drafts.get(a);if(d)d.err=text;message(`${a}：${text}`,true)}
      }
      finally{busy=false;submit.disabled=false;submit.textContent='覆盖导入'}
    };
    function switchAgent(prev,next){
      drafts.set(prev,{ids:ids.value,time:time.value,err:err.textContent});
      const d=drafts.get(next);
      ids.value=d?.ids??'';err.textContent=d?.err??'';
      time.value=d?.time||(root.open?localInput(Date.now()):'');
    }
    return {root,switchAgent,sync(){root.hidden=!can('model_provider_import')}};
  }

  function open(){
    if(!dlg.open){dlg.showModal();search.focus()}
    void load();
  }
  openBtn.onclick=open;
  closeBtn.onclick=()=>dlg.close();
  dlg.addEventListener('close',()=>{confirming=null;openBtn.focus()});
  agentSel.onchange=()=>{const prev=agent;agent=agentSel.value;imp.switchAgent(prev,agent);data=null;selected=null;confirming=null;paint();void load()};   // 保留搜索词
  search.oninput=()=>{confirming=null;paintList();paintDetail()};
  search.onkeydown=ev=>{if(ev.key==='ArrowDown'){ev.preventDefault();list.querySelector('button')?.focus()}};
  list.addEventListener('keydown',ev=>{
    if(ev.key!=='ArrowDown'&&ev.key!=='ArrowUp')return;
    const btns=[...list.querySelectorAll('button')],i=btns.indexOf(document.activeElement);
    if(i<0)return;ev.preventDefault();btns[Math.max(0,Math.min(btns.length-1,i+(ev.key==='ArrowDown'?1:-1)))].focus();
  });
  reloadBtn.onclick=()=>void load();
  // 旧“刷新模型”完成后若诊断已打开则重读；seq 保证只采用最新结果。
  anchor.addEventListener('models-refreshed',()=>{if(dlg.open)void load()});
  return {open,reload:load};
}
