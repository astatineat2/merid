// 本次设置并启动：只登记运行，实际派活回到宿主。本次设置不写入预设或已保存设置。
// 全部文本经 textContent 渲染；异步结果按会话代号丢弃迟到响应，避免旧项目结果显示在新项目中。
import {copyTextWithFallback,fmtDuration} from './ui.js';

export const VISIBILITY_META={
  desktop:{name:'桌面可见',desc:'启用通道 B（仅 Windows，实验性）：全部 Codex 节点在桌面开会话，可旁观与接管'},
  hybrid:{name:'混合',desc:'启用通道 B（仅 Windows，实验性）：实现与独立代码审查走桌面，其余 Codex 节点走后台'},
  background:{name:'后台',desc:'全部 Codex 节点在后台运行，不占用桌面窗口'},
};
export const LOCATION_NAMES={desktop:'Codex 桌面',background:'后台',host:'宿主主控',manual:'人工'};
const AGENT_NAMES={codex:'Codex',claude:'Claude',dsh:'DSH',gemini:'Antigravity',host:'主控',user:'你'};
const TRUST_NAMES={L1:'L1（每步问你）',L2:'L2（拍板与合并问你）',L3:'L3（非高危自动推进）'};
const BACKSLASH=String.fromCharCode(92);
const DIFF_NAMES={easy:'简单',medium:'中等',hard:'困难'};
const PREF_NAMES={balanced:'均衡',quality:'质量',cost:'成本',speed:'速度'};
const PREF_BASIS={quality:'只比首次通过率（一次交付即通过、无返工的比例），不看费用和耗时',
  cost:'只比每条任务的平均实扣费用，要求每条都已实扣结账（无未结账、冲突或仅估算）',
  speed:'只比平均耗时，要求每条耗时都已记录',
  balanced:'三项先换成 0–1 分再等权平均：质量分＝首次通过率，费用分＝1 ÷（1＋平均实扣美元），速度分＝1 ÷（1＋平均耗时分钟）；要求实扣与耗时都完整'};
// 各偏好在首次通过率之外额外要求的证据；与宿主 rankModels 的判定一致。
const PREF_NEEDS={quality:'',cost:'，且每条都已实扣结账（无未结账、冲突或仅估算）',speed:'，且每条耗时都已记录',balanced:'，且每条都已实扣结账、耗时都已记录'};
const CHANNEL_NAMES={codex_desktop:'Codex 桌面',codex:'Codex 后台',claude:'Claude',dsh:'DSH',gemini:'Antigravity'};
const PROBE_TTL='30 分钟';
const ROW_REASONS={eligible:'可比较',insufficient:'样本不足',incomplete:'证据不完整',no_acceptance:'无最终通过记录',invalid:'证据无效或重复'};
const REC_REASONS={locked:'已锁定原模型（本次选项、节点覆盖、显式型号或复用桌面会话）：不比较、不换模，宿主不返回候选证据。',
  not_applicable:'本次未启用开发步骤或开发岗位由主控承担，推荐不适用。',unknown_model:'主选或候选不是具体型号，无法比较。',
  tie:'候选得分持平，暂不推荐换模。',policy:'推荐型号不符合型号策略，未采用。',review_collision:'推荐型号与代码审查重叠，为保持独立审查未采用。',
  channel_change:'推荐需要更换渠道或运行位置，未采用。',unavailable:'推荐型号当前不可用（熔断、连通失败或探测不符），暂不推荐。',
  approval:'需要人工批准（L1、费用守卫或未开启故障切换），未自动应用。',upgrade:'属于升级型号或更高推理强度，需人工批准，未自动应用。',
  subscription:'涉及订阅池路由，未自动应用。',budget:'本次启用了预算，未自动应用。'};

// 仅按实际路径匹配：统一分隔符与末尾斜杠，Windows 盘符路径不区分大小写。绝不按名称或 cwd 猜测。
export function normalizeProjectPath(p){
  let s=String(p??'').trim().split(BACKSLASH).join('/');
  while(s.length>1&&s.endsWith('/')&&!/^[a-z]:[/]$/i.test(s))s=s.slice(0,-1);
  if(/^[a-z]:/i.test(s)||s.startsWith('//'))s=s.toLowerCase();
  return s;
}
export function matchDesktopProjects(list,repoPath){
  const want=normalizeProjectPath(repoPath);
  if(!want)return [];
  return (Array.isArray(list)?list:[]).filter(p=>p&&typeof p.id==='string'&&p.id&&normalizeProjectPath(p.path)===want);
}
export function executionSummary(execution){
  if(!execution||typeof execution!=='object')return null;
  const counts={};
  for(const p of Array.isArray(execution.placements)?execution.placements:[])counts[p.location]=(counts[p.location]??0)+1;
  return {
    mode:VISIBILITY_META[execution.visibility]?.name??String(execution.visibility??'未知'),
    trust:execution.trustLevel?String(execution.trustLevel):'',
    project:execution.repoPath?String(execution.repoPath):'',
    desktopProjectId:execution.desktopProjectId?String(execution.desktopProjectId):'',
    where:Object.entries(counts).map(([k,n])=>`${LOCATION_NAMES[k]??k} ${n}`).join(' · '),
  };
}

function el(tag,cls,text){
  const e=document.createElement(tag);
  if(cls)e.className=cls;
  if(text!==undefined)e.textContent=String(text);
  return e;
}
function btn(text,cls,onClick,focusKey){
  const b=el('button',cls,text);
  b.type='button';
  b.onclick=onClick;
  if(focusKey)b.dataset.focusKey=focusKey;
  return b;
}
function kv(k,v){
  const cell=el('div','insp-kv');
  cell.append(el('small','',k),el('strong','',v));
  return cell;
}
function callout(tone,text){return el('div','insp-callout '+tone,text)}
function blockedText(reason){
  if(reason==='desktop_project_required')return '有节点需要在 Codex 桌面运行，但尚未绑定已注册的桌面项目，宿主拒绝启动。请先完成桌面项目注册与确认，或改选「后台」。';
  return '宿主拒绝启动：'+String(reason||'未说明原因');
}

// getContext(): {connected,repoPath,projectLabel,conversationId,conversationCandidates,goal,draftDirty}
// conversationId 只来自宿主真实提供的 controllerConversationId；候选仅作为显式选项，绝不自动采用。
export function mountLaunch({api,can,message,getContext,onStarted}){
  let gen=0,st=null,dlg=null,refs=null;
  const live=s=>s===st&&s.gen===gen;
  const typingConv=()=>Boolean(dlg&&document.activeElement?.dataset?.focusKey==='launch-conv'&&dlg.contains(document.activeElement));
  function ensureDialog(){
    if(dlg)return dlg;
    dlg=el('dialog','launch-dialog');
    dlg.setAttribute('aria-labelledby','launchTitle');
    dlg.oncancel=e=>{e.preventDefault();close()};
    document.body.append(dlg);
    return dlg;
  }
  // 硬性阻断：禁用全部设置。会话 ID 为空单独处理，只禁止预览与确认，便于用户在弹窗内填写。
  function blockers(s){
    const list=[];
    if(!s.connected)list.push('工作台尚未连接宿主，无法登记运行。请等待连接或回到宿主操作。');
    else if(!can('workflow_run'))list.push('当前控制台不提供工作流启动登记。请回到宿主聊天，由主控调用 agent_orchestrate 启动（字段一致）。');
    if(!s.repoPath)list.push('尚未选择项目。请先在顶部「项目」下拉中选择目标项目；本次启动不会改为全局运行。');
    if(!s.goal)list.push('彩排目标为空，请先填写本次目标。');
    return list;
  }
  const CONV_MISSING='请填写本次要绑定的宿主会话 ID。为空时不能预览或确认。';
  const previewDisabled=s=>s.busy||!s.visibility||!s.conversationId||blockers(s).length>0||s.desktop.status==='loading';
  const needsDesktop=s=>s.visibility==='desktop'||s.visibility==='hybrid';
  const chosenDesktopId=s=>needsDesktop(s)&&s.desktop.status==='ok'?s.desktop.chosen:null;
  function buildArgs(s){
    const a={conversationId:s.conversationId,goal:s.goal,repoPath:s.repoPath,visibility:s.visibility};
    if(s.trustMode==='once')a.trustLevel=s.trustLevel;
    const dp=chosenDesktopId(s);
    if(dp)a.desktopProjectId=dp;
    // 推荐关闭时整项省略；开启后只作用于本次开发岗位，候选仅限已配置主选与备用。
    const r=s.rec;
    if(r.on&&can('model_performance'))a.recommendation={enabled:true,autoApply:r.auto,difficulty:r.difficulty,preference:r.preference,locked:r.locked};
    return a;
  }
  function open({goal,cost=false}={}){
    if(st)return;
    const ctx=getContext();
    const controller=typeof ctx.conversationId==='string'?ctx.conversationId.trim():'';
    const candidates=(Array.isArray(ctx.conversationCandidates)?ctx.conversationCandidates:[])
      .filter(c=>c&&typeof c.id==='string'&&c.id.trim()&&c.id.trim()!==controller)
      .map(c=>({id:c.id.trim(),label:String(c.label??'')}));
    st={gen:++gen,phase:'settings',busy:false,notice:null,
      connected:Boolean(ctx.connected),repoPath:ctx.repoPath||'',projectLabel:ctx.projectLabel||'',
      controllerId:controller,conversationId:controller,convSource:controller?'controller':'',candidates,
      goal:String(goal||ctx.goal||'').trim(),draftDirty:Boolean(ctx.draftDirty),
      visibility:null,trustMode:'inherit',trustLevel:'L2',inheritedTrust:null,inheritedError:null,inheritSeq:0,
      desktop:{status:'idle',matches:[],chosen:null},preview:null,previewArgs:null,
      rec:{on:cost,auto:false,difficulty:'medium',preference:cost?'cost':'balanced',locked:false}};
    ensureDialog();render();
    if(typeof dlg.showModal==='function')dlg.showModal();else dlg.setAttribute('open','');
    void loadInherited(st);
  }
  function close(force=false){
    if(!force&&st?.busy&&st.phase==='starting')return;
    if(st)clearTimeout(st.inheritTimer);
    gen++;st=null;refs=null;
    if(dlg?.open)dlg.close();
    dlg?.replaceChildren();
  }
  // 继承设置按「会话 + 序号」丢弃迟到响应：会话改动后旧请求的结果不再写入。
  async function loadInherited(s){
    const seq=++s.inheritSeq,conv=s.conversationId;
    s.inheritedTrust=null;s.inheritedError=null;
    if(!conv||blockers(s).length)return;
    const current=()=>live(s)&&seq===s.inheritSeq&&conv===s.conversationId;
    try{
      const r=await api('workflow_run',{runAction:'preview',conversationId:conv,goal:s.goal,repoPath:s.repoPath});
      if(!current())return;
      s.inheritedTrust=typeof r?.trustLevel==='string'?r.trustLevel:null;
      if(s.inheritedTrust&&s.trustMode==='inherit')s.trustLevel=s.inheritedTrust;
    }catch(e){if(current())s.inheritedError=e.message}
    if(current())softOrRender(s);
  }
  const inheritText=s=>!s.conversationId?'沿用当前设置（填写宿主会话后读取）':s.inheritedTrust?`沿用当前设置（${TRUST_NAMES[s.inheritedTrust]??s.inheritedTrust}）`:s.inheritedError?'沿用当前设置（读取失败，由宿主按项目或全局设置决定）':'沿用当前设置（读取中…）';
  // 正在输入会话 ID 时只更新依赖它的局部元素，不重绘整个弹窗，避免丢失焦点与输入法组合。
  function soft(s){
    if(!refs||!live(s))return;
    refs.convErr.hidden=Boolean(s.conversationId);
    refs.inherit.textContent=inheritText(s);
    if(refs.go)refs.go.disabled=previewDisabled(s);
    if(refs.sel)refs.sel.value=s.trustLevel;
    if(refs.notice)refs.notice.hidden=!s.notice;
  }
  function softOrRender(s){if(typingConv())soft(s);else render()}
  function setConversation(s,id,source){
    const v=String(id??'').trim();
    if(v===s.conversationId&&source===s.convSource)return false;
    const same=v===s.conversationId;
    s.conversationId=v;s.convSource=v?source:'';
    changed(s);
    if(!same){
      s.saved=null;s.draftPreview=null;s.draftReason=null;
      clearTimeout(s.inheritTimer);
      if(source==='manual'){
        // 输入期间先作废旧请求，停顿后再读取，避免逐字发请求。
        s.inheritSeq++;s.inheritedTrust=null;s.inheritedError=null;
        s.inheritTimer=setTimeout(()=>{if(live(s))void loadInherited(s)},400);
      }else void loadInherited(s);
    }
    return true;
  }
  async function loadDesktop(s){
    if(s.desktop.status==='loading')return;
    if(!can('desktop_projects')){s.desktop={status:'unsupported',matches:[],chosen:null};render();return}
    s.desktop={status:'loading',matches:[],chosen:null};render();
    try{
      const r=await api('desktop_projects',{});
      if(!live(s))return;
      const matches=matchDesktopProjects(r?.projects,s.repoPath);
      s.desktop={status:'ok',matches,chosen:matches.length===1?matches[0].id:null,canRegister:r?.canRegister===true};
    }catch(e){
      if(!live(s))return;
      s.desktop={status:'error',error:e.message,matches:[],chosen:null};
    }
    s.preview=null;render();
  }
  function changed(s){s.preview=null;s.previewArgs=null;s.notice=null;s.phase='settings'}
  async function doPreview(){
    const s=st;
    if(!s||previewDisabled(s))return;
    const args=buildArgs(s);
    s.busy=true;s.notice=null;render();
    try{
      const r=await api('workflow_run',{...args,runAction:'preview'});
      if(!live(s)||JSON.stringify(args)!==JSON.stringify(buildArgs(s)))return;
      if(r?.status==='confirmation_required'&&r.preview){s.preview=r.preview;s.previewArgs=args;s.phase='preview'}
      else if(r?.status==='blocked')s.notice={tone:'err',text:blockedText(r.reason)};
      else s.notice={tone:'err',text:'宿主没有返回本次预览，未登记任何运行。'};
    }catch(e){if(live(s))s.notice={tone:'err',text:'预览失败：'+e.message}}
    finally{if(live(s)){s.busy=false;render()}}
  }
  function confirmBlockers(s){
    const p=s.preview,list=[];
    if(!p)return ['尚未生成预览。'];
    if(!s.previewArgs?.conversationId||s.previewArgs.conversationId!==s.conversationId)list.push('宿主会话 ID 为空或已改动，请返回重新预览。');
    if(p.repoPath&&normalizeProjectPath(p.repoPath)!==normalizeProjectPath(s.repoPath))list.push('预览的目标项目与当前选择不一致，请返回重新预览。');
    const desk=(p.placements??[]).some(x=>x.location==='desktop');
    if(desk&&p.desktopProjectId&&p.desktopProjectId!==chosenDesktopId(s))list.push('项目绑定已变化，请返回刷新并重新预览。');
    if(desk&&!p.desktopProjectId){
      if(s.desktop.status==='unsupported')list.push('本次有节点需要在 Codex 桌面运行，但当前控制台无法读取 Codex 桌面项目，无法绑定。可返回改选「后台」，或回到宿主处理；工作台不会自动降级。');
      else if(s.desktop.status==='ok'&&s.desktop.matches.length>1)list.push('本次有节点需要在 Codex 桌面运行：发现多个路径相同的桌面项目，请在 Codex 中消除重复登记后刷新。');
      else list.push('本次有节点需要在 Codex 桌面运行，但该项目尚未绑定已注册的 Codex 桌面项目。请先在 Codex 桌面添加目录并刷新，或返回改选「后台」；工作台不会自动降级。');
    }
    return list;
  }
  async function confirmStart(){
    const s=st;
    if(!s||s.busy||confirmBlockers(s).length)return;
    s.busy=true;s.phase='starting';s.notice=null;render();
    try{
      const r=await api('workflow_run',{...s.previewArgs,runAction:'start',confirmation:'confirmed',previewId:s.preview.id});
      if(!live(s))return;
      if(r?.status==='started'&&r.run){
        const mode=VISIBILITY_META[s.preview.visibility]?.name??s.preview.visibility;
        s.busy=false;close();
        message(r.run.controller?.state==='pending'?'计划待领取。请在「监控 → 工作流历史」展开记录，点「复制给主控」并发到选定会话。':`已登记本次运行（${mode} · ${s.preview.trustLevel??''}）。工作台只登记，实际派活请回到宿主聊天由主控发起。`);
        onStarted?.(r.run);
        return;
      }
      s.phase='preview';
      if(r?.status==='confirmation_required'&&r.preview){
        s.preview=r.preview;
        s.notice={tone:'warn',text:'预览已过期或设置已变化，下面是最新安排。请核对后再次确认，未登记任何运行。'};
      }else if(r?.status==='blocked'){
        if(r.preview)s.preview=r.preview;
        s.notice={tone:'err',text:blockedText(r.reason)};
      }else s.notice={tone:'err',text:`宿主返回了无法识别的启动回执（状态：${r?.status??'未知'}），登记结果待核实。请先到监控页「工作流」运行历史核对是否已登记，再决定是否重新确认，避免重复登记。`};
    }catch(e){
      if(live(s)){s.phase='preview';s.notice={tone:'err',text:'启动请求未收到确认回执：'+e.message+'。宿主可能已登记，登记结果待核实。请先到监控页「工作流」运行历史核对，再决定是否重新确认，避免重复登记。'}}
    }finally{if(live(s)){s.busy=false;render()}}
  }

  function radio(name,value,checked,disabled,title,desc,onPick){
    const lab=el('label','launch-opt');
    const input=el('input');
    input.type='radio';input.name=name;input.value=value;input.checked=checked;input.disabled=disabled;
    input.dataset.focusKey=name+':'+value;
    input.onchange=()=>{if(input.checked)onPick()};
    const text=el('span');
    text.append(el('strong','',title));
    if(desc)text.append(el('small','',desc));
    lab.append(input,text);
    return lab;
  }
  function section(title){
    const f=el('fieldset','launch-sec');
    f.append(el('legend','',title));
    return f;
  }
  function paintDesktop(s,box){
    const d=s.desktop,refresh=btn('刷新桌面项目','ghost',()=>{if(live(s))void loadDesktop(s)},'desk-refresh');
    refresh.disabled=s.busy||d.status==='loading';
    if(d.status==='idle'||d.status==='loading'){box.append(el('small','','正在读取 Codex 桌面已注册项目…'));return}
    if(d.status==='unsupported'){
      box.append(callout('warn','当前控制台不支持读取 Codex 桌面项目，无法绑定桌面会话。含桌面节点的方案不能从工作台启动；可改选「后台」，或回到宿主处理。'));
      return;
    }
    if(d.status==='error'){
      box.append(callout('err','读取 Codex 桌面项目失败：'+d.error+'。请确认 Codex 桌面已打开并连接，然后刷新。'),refresh);
      return;
    }
    if(!d.matches.length){
      box.append(callout('warn',`该项目尚未在 Codex 桌面注册（按实际路径「${s.repoPath}」未找到匹配）。请在 Codex 桌面中使用原生「添加目录」添加这个文件夹，再点击「刷新桌面项目」。工作台不会替你注册。`),refresh);
      return;
    }
    if(d.matches.length===1){
      const m=d.matches[0];
      box.append(el('small','',`已按实际路径匹配桌面项目：${m.label||m.path}（${m.id}）`),refresh);
      return;
    }
    box.append(callout('warn',`同一路径对应 ${d.matches.length} 个项目，已暂停绑定。请在 Codex 中核对登记，确保只保留一个匹配项后刷新。`));
    box.append(refresh);
  }
  function paintConversation(s,body,blocked){
    const sec=section('本次绑定的宿主会话（必填）');
    sec.append(el('small','','只把本次运行登记到这个宿主会话；工作台不派活，实际派活回到该宿主聊天由主控发起。请确认它是当前项目、仍在进行中的会话。'));
    const input=el('input');
    input.type='text';input.value=s.conversationId;input.disabled=s.busy||blocked;input.spellcheck=false;input.autocomplete='off';
    input.placeholder='粘贴本次宿主会话 ID';input.dataset.focusKey='launch-conv';
    input.setAttribute('aria-label','本次宿主会话 ID');
    // 输入时只更新状态与局部元素；不整体重绘，避免丢失焦点或打断输入法。
    input.oninput=()=>{if(live(s)&&setConversation(s,input.value,'manual'))soft(s)};
    sec.append(input);
    const src=s.convSource==='controller'?'来源：宿主提供的当前会话':s.convSource==='candidate'?'来源：你选用的本项目候选':s.convSource==='manual'?'来源：你手动填写':'';
    if(src)sec.append(el('small','',src));
    if(s.controllerId&&s.conversationId!==s.controllerId){
      const back=btn('改回宿主提供的会话','ghost',()=>{if(live(s)){setConversation(s,s.controllerId,'controller');render()}},'launch-conv-controller');
      back.disabled=s.busy||blocked;sec.append(back);
    }else if(!s.controllerId)sec.append(el('small','','宿主未提供当前会话 ID，请手动填写或粘贴。'));
    if(s.candidates.length){
      sec.append(el('small','','可选主控会话（请核对后点选，不会自动采用）：'));
      for(const c of s.candidates){
        const b=btn(`使用 ${c.id}${c.label?'（'+c.label+'）':''}`,'ghost',()=>{if(live(s)){setConversation(s,c.id,'candidate');render()}},'launch-conv-cand:'+c.id);
        b.disabled=s.busy||blocked||(s.conversationId===c.id&&s.convSource==='candidate');sec.append(b);
      }
    }
    const err=callout('err',CONV_MISSING);err.hidden=Boolean(s.conversationId);sec.append(err);
    body.append(sec);
    return err;
  }
  // Draft state is kept by the host. A reopened dialog always needs a new preview.
  async function draftRequest(s,draftAction,extra={}){
    if(!live(s)||s.busy||!s.conversationId||s.phase!=='settings')return;
    const conv=s.conversationId;
    s.busy=true;s.notice=null;s.draftPreview=null;s.draftReason=null;render();
    try{
      const reply=await api('desktop_draft',{draftAction,conversationId:conv,repoPath:s.repoPath,
        ...(s.saved?{id:s.saved.id}:{}),...extra});
      if(!live(s)||s.conversationId!==conv)return;
      s.draftRoot=reply.root;s.saved=reply.draft;s.draftPreview=reply.preview;
      s.draftReason=reply.reason;
      if(reply.reason==='released')s.notice={tone:'ok',text:'已解除待办并保留未决记录。未重发任务，未删除目录或取消运行。'};
      if(draftAction==='cancel')s.notice={tone:'ok',text:'已清除待办，目录和已登记的运行保持不变。'};
    }catch(e){
      // A lost reply may follow a successful write. Read only, never replay it.
      if(live(s)&&draftAction!=='get'){
        try{
          const current=await api('desktop_draft',{draftAction:'get',conversationId:conv,repoPath:s.repoPath});
          if(live(s)&&s.conversationId===conv){s.saved=current.draft;s.draftRoot=current.root}
        }catch{/* keep the last known draft and allow a manual read */}
      }
      if(live(s))s.notice={tone:'err',text:e.message+'。可重新读取待办核对状态。'};
    }finally{if(live(s)){s.busy=false;render()}}
  }
  function paintDraft(s,body){
    if(!s.connected||!s.repoPath||!can('desktop_draft'))return;
    const box=section('项目文件夹与待办');
    const control=(label,key,fn,disable=false)=>{
      const b=btn(label,['confirm','handoff'].includes(key)?'primary':'ghost',fn,'draft-'+key);
      b.disabled=s.busy||disable;box.append(b);
    };
    control(s.draftRoot?'重新读取待办':'新建文件夹或恢复待办','get',()=>{
      if(!s.conversationId){message(CONV_MISSING,true);return}
      void draftRequest(s,'get');
    });
    const d=s.saved;
    if(!d){
      if(!s.draftRoot)box.append(el('small','','可从原项目和宿主会话恢复任务，或新建项目文件夹。'));
      else{
        box.append(el('small','',`新目录保存在 ${s.draftRoot}。同名目录会沿用，文件保持不变。`));
        const name=el('input');name.type='text';name.placeholder='新文件夹名称';name.disabled=s.busy;
        name.setAttribute('aria-label','新文件夹名称');name.dataset.focusKey='draft-folder';
        name.value=s.folder??'';name.oninput=()=>{s.folder=name.value};box.append(name);
        const save=newFolder=>{
          if(!s.conversationId){message(CONV_MISSING,true);return}
          if(newFolder&&!name.value.trim()){message('请填写文件夹名称',true);return}
          const {goal,visibility,trustLevel,recommendation}=buildArgs(s);
          void draftRequest(s,'prepare',{goal,visibility,trustLevel,recommendation,...(newFolder?{folderName:name.value}:{})});
        };
        const disabled=!needsDesktop(s)||!s.goal;
        control('创建文件夹并保存待办','new',()=>save(true),disabled);
        control('保存当前目录待办','save',()=>save(false),disabled);
        if(disabled)box.append(el('small','','填写会话与目标，选择桌面可见或混合后即可保存。'));
      }
    }else{
      box.append(kv('待办目标',d.goal),kv('项目目录',d.path),
        kv('任务设置',VISIBILITY_META[d.visibility].name+' · '+(d.trustLevel??'继承目标项目设置')));
      control('复制目录','copy',async()=>{
        await copyTextWithFallback(d.path,{api,message,title:'复制目录',okText:'目录已复制'});
      });
      if(d.status==='started'){
        box.append(callout('ok','已登记运行，尚未由工作台派发。请回到原宿主会话继续。'),kv('运行编号',d.runId));
        control('复制交接信息','handoff',async()=>{
          const text=['请按已确认的经纬工作流继续，先核对运行状态，已发任务不要重发。',d.path,d.runId,d.goal].join('\n');
          await copyTextWithFallback(text,{api,message,title:'复制交接信息',okText:'已复制，回到宿主会话后粘贴即可'});
        });
      }else{
        const p=s.draftPreview;
        if(p){
          if(s.draftReason==='preview_changed')box.append(callout('warn','设置或绑定已变化，请重新核对。'));
          box.append(kv('匹配到的桌面项目',p.desktopProjectId),kv('本次自主权',TRUST_NAMES[p.trustLevel]));
          const ul=el('ul','launch-place');ul.append(...p.placements.map(placementRow));box.append(ul);
          if(p.recommendation)paintRecPreview({...s,preview:p,previewArgs:d},box);
          control('确认绑定并登记（不派活）','confirm',()=>void draftRequest(s,'confirm',{previewId:p.id}));
        }else{
          const text=d.status==='registering'?'登记回执待核实，请刷新找回原运行。':
            s.draftReason==='ambiguous'?'同一路径对应多个项目，无法绑定。请先在 Codex 核对。':
            '目录已就绪，尚未派发。请在 Codex 添加此目录，已添加可直接刷新。';
          box.append(callout('warn',text));
        }
        control(d.status==='registering'?'核对登记回执':'刷新登记并预览','refresh',()=>void draftRequest(s,'refresh'));
        if(d.status==='registering'&&s.draftReason==='no_receipt'){
          box.append(callout('warn','未查到回执。请在宿主核对运行历史。解除只会移出待办，迟到的运行仍可能出现，不会自动重发。'),
            kv('桌面项目 ID',d.projectId),kv('待办编号',d.id));
          const label=el('label','launch-opt'),ack=el('input');
          ack.type='checkbox';ack.dataset.focusKey='draft-ack';
          label.append(ack,el('span','','我已核对运行历史，未发现对应运行'));box.append(label);
          const release=btn('解除待办，保留未决记录','ghost',()=>{
            if(ack.checked)void draftRequest(s,'release',{acknowledged:true,previewId:d.previewId});
          },'draft-release');
          release.disabled=true;ack.onchange=()=>{release.disabled=!ack.checked||s.busy};
          box.append(release);
        }
      }
      if(d.status!=='registering')control(d.status==='started'?'清除待办记录':'取消待办，保留目录','cancel',()=>void draftRequest(s,'cancel'));
    }
    body.append(box);
  }
  function paintSettings(s,body,actions){
    if(s.saved){body.append(kv('绑定宿主会话',s.conversationId));paintDraft(s,body);return}
    const blocks=blockers(s);
    for(const b of blocks)body.append(callout('err',b));
    if(s.draftDirty)body.append(callout('warn','阵型有未保存改动：本次按已保存的设置运行，草稿不会被使用或保存。'));
    const convErr=paintConversation(s,body,blocks.length>0);
    const vis=section('本次可见性（必选）');
    for(const [key,meta] of Object.entries(VISIBILITY_META)){
      vis.append(radio('launch-vis',key,s.visibility===key,s.busy||blocks.length>0,meta.name,meta.desc,()=>{
        s.visibility=key;changed(s);
        if(needsDesktop(s)&&s.desktop.status==='idle')void loadDesktop(s);else render();
      }));
    }
    body.append(vis);
    const trust=section('本次自主权');
    const inheritRadio=radio('launch-trust','inherit',s.trustMode==='inherit',s.busy||blocks.length>0,inheritText(s),'不传自主权，由宿主取项目或全局设置',()=>{s.trustMode='inherit';if(s.inheritedTrust)s.trustLevel=s.inheritedTrust;changed(s);render()});
    trust.append(inheritRadio);
    const once=radio('launch-trust','once',s.trustMode==='once',s.busy||blocks.length>0,'仅本次修改','只影响这一次运行，不写入预设',()=>{s.trustMode='once';changed(s);render()});
    const sel=el('select');
    for(const [k,v] of Object.entries(TRUST_NAMES))sel.add(new Option(v,k));
    sel.value=s.trustLevel;sel.disabled=s.trustMode!=='once'||s.busy;sel.dataset.focusKey='launch-trust-level';
    sel.setAttribute('aria-label','本次自主权等级');
    sel.onchange=()=>{s.trustLevel=sel.value;changed(s);render()};
    once.append(sel);trust.append(once);body.append(trust);
    if(can('model_performance'))paintRecSettings(s,body,blocks.length>0);
    if(needsDesktop(s)){
      const desk=section('Codex 桌面项目');
      paintDesktop(s,desk);
      body.append(desk);
    }
    paintDraft(s,body);
    const go=btn(s.busy?'正在生成预览…':'生成预览','primary',()=>void doPreview(),'launch-preview');
    go.disabled=previewDisabled(s);
    if(!s.visibility&&!blocks.length)go.title='请先选择本次可见性';
    actions.append(go);
    refs={go,convErr,sel,inherit:inheritRadio.querySelector('strong')};
  }
  function check(key,on,disabled,title,desc,onSet){
    const lab=el('label','launch-opt'),input=el('input'),text=el('span');
    input.type='checkbox';input.checked=on;input.disabled=disabled;input.dataset.focusKey=key;
    input.onchange=()=>onSet(input.checked);
    text.append(el('strong','',title));if(desc)text.append(el('small','',desc));
    lab.append(input,text);return lab;
  }
  function pick(key,label,pairs,value,disabled,onSet){
    const lab=el('label','bg-field'),sel=el('select');
    for(const [k,v] of pairs)sel.add(new Option(v,k));
    sel.value=value;sel.disabled=disabled;sel.dataset.focusKey=key;sel.onchange=()=>onSet(sel.value);
    lab.append(el('span','',label),sel);return lab;
  }
  function paintRecSettings(s,body,blocked){
    const r=s.rec,off=s.busy||blocked,set=fn=>v=>{fn(v);changed(s);render()};
    const sec=section('智能推荐（可选 · 仅本次开发岗位）');
    sec.append(el('small','','只在已配置的开发主选与备用之间，按本项目历史证据比较；不探测、不改写任何配置。'));
    sec.append(check('rec-on',r.on,off,'启用智能推荐','默认关闭，每次打开重置',set(v=>{r.on=v;if(!v)r.auto=false})));
    if(r.on){
      sec.append(check('rec-auto',r.auto,off,'自动应用到本次计划','条件全部满足才替换本次开发型号，否则只给建议',set(v=>{r.auto=v})));
      const row=el('div','bg-bar');
      row.append(pick('rec-diff','难度',Object.entries(DIFF_NAMES),r.difficulty,off,set(v=>{r.difficulty=v})),
        pick('rec-pref','偏好',Object.entries(PREF_NAMES),r.preference,off,set(v=>{r.preference=v})));
      sec.append(row,check('rec-lock',r.locked,off,'本次锁定原模型','不比较、不换模；锁定后宿主不返回候选证据',set(v=>{r.locked=v})));
    }
    body.append(sec);
  }
  const money=m=>m==null?'未知':'$'+(m/1e6).toLocaleString('en-US',{maximumFractionDigits:6});
  // 渠道取宿主返回的实际渠道（含 Codex 桌面），缺失时才退回代理名。
  const channelName=x=>CHANNEL_NAMES[x.channel]??(x.channel?String(x.channel):AGENT_NAMES[x.agent]??x.agent??'渠道未知');
  const modelName=x=>`${channelName(x)} · ${x.model??'型号未知'}${x.effort?' · '+x.effort:''}`;
  const candName=(x,i)=>`${i?'备用 '+i:'主选'} · ${modelName(x)}`;
  // 每行只说明本偏好下实际缺的那项证据。
  function rowWhy(x,pref){
    if(x.reason==='insufficient'&&!x.samples)return '无样本';
    if(x.reason!=='incomplete')return ROW_REASONS[x.reason]??String(x.reason??'未说明');
    if(typeof x.denominator==='number'&&typeof x.samples==='number'&&x.denominator<x.samples)return '证据不完整：部分样本未核实或首次是否通过未知';
    const miss=[];
    if(pref!=='speed'&&pref!=='quality'&&x.meanCostMicros==null)miss.push('实扣未全部结账');
    if(pref!=='cost'&&pref!=='quality'&&x.meanDurationMs==null)miss.push('耗时未全部记录');
    return miss.length?'证据不完整：'+miss.join('、'):ROW_REASONS.incomplete;
  }
  // 标题由 recTitle 给出，正文不再重复「已应用」「仅建议」。
  const SUGGEST=new Set(['suggested','probe_required','approval','upgrade','subscription','budget']);
  function recTitle(r,win,applied){
    if(applied)return '已应用到本次计划';
    if(r.reason==='current')return '保持当前主选';
    if(win&&r.winner&&SUGGEST.has(r.reason))return '仅建议';
    return '暂不推荐';
  }
  function recReason(r,rows,win){
    const name=win?modelName(win):'';
    switch(r.reason){
      case 'applied':return `本次开发岗位改用 ${name}，仅本次生效，不改写配置。实际派活时会再核对一次连通探测：若届时该型号探测缺失或已超过 ${PROBE_TTL}，派活会被拒绝，需手动复测该型号后重试。`;
      case 'suggested':return `${name} 在证据上更优。未开启自动应用，本次仍按原主选运行；如要改用，请手动设置该型号，且其连通探测缺失或超过 ${PROBE_TTL} 时须先复测。`;
      case 'current':return '当前主选在证据上最优，本次不换模。';
      case 'insufficient':
        if(rows.length<2)return '没有可比较的备用模型：请先在阵型中为开发岗位配置备用。';
        if(rows.every(x=>!x.samples))return '本项目尚无该难度的开发样本，暂不推荐。';
        return `候选证据不足：主选与至少一个备用都需有不少于 ${r.minSamples??5} 个已核实样本（不含未核实）且至少一次最终通过${PREF_NEEDS[r.preference]??PREF_NEEDS.balanced}。`;
      case 'probe_required':return `${name} 在证据上更优，但其连通探测缺失或已超过 ${PROBE_TTL}，未自动应用。请手动复测该型号后重新预览。`;
    }
    const t=REC_REASONS[r.reason];
    return t?(name&&SUGGEST.has(r.reason)?`${name} 在证据上更优，但${t}`:t):`原因未说明（${r.reason??'无'}）。`;
  }
  function paintRecPreview(s,body){
    if(!s.previewArgs?.recommendation)return;
    const r=s.preview.recommendation,sec=section('智能推荐（本次开发岗位）');
    body.append(sec);
    if(!r||typeof r!=='object'){sec.append(callout('warn','宿主未返回推荐证据：本次按原阵型运行，未应用任何推荐。'));return}
    const rows=Array.isArray(r.rows)?r.rows:[],win=Number.isInteger(r.winner)?rows[r.winner]??null:null;
    const applied=r.applied===true&&r.reason==='applied'&&Boolean(win);
    const state=recTitle(r,win,applied);
    sec.append(callout('warn',`${state} · ${applied||r.reason!=='applied'?recReason(r,rows,win):'宿主未返回应用证据，不视为已应用。'}`));
    if(r.reason==='locked')return;
    sec.append(el('small','',`难度 ${DIFF_NAMES[r.difficulty]??r.difficulty??'—'} · 偏好 ${PREF_NAMES[r.preference]??r.preference??'—'}：${PREF_BASIS[r.preference]??''} · 自动应用 ${r.autoApply?'开':'关'}`));
    if(!rows.length)return;
    // 候选列表可聚焦，键盘用户可定位并滚动阅读证据。
    const ul=el('ul','launch-place');
    ul.tabIndex=0;ul.setAttribute('aria-label','推荐候选证据');
    rows.forEach((x,i)=>{
      const li=el('li'),rate=typeof x.firstPassRate==='number'&&x.denominator>0?`${Math.round(x.firstPassRate*100)}%（分母 ${x.denominator}）`:'无有效分母';
      li.append(el('strong','',candName(x,i)),el('small','',`样本 ${x.samples??'未知'} · 首次通过率 ${rate} · 均价 ${money(x.meanCostMicros)} · 平均耗时 ${x.meanDurationMs==null?'未知':fmtDuration(x.meanDurationMs)} · ${rowWhy(x,r.preference)}`));
      // 徽标跟随标题状态：只有「仅建议」才称推荐，暂不推荐时只陈述证据排名。
      if(i===r.winner)li.append(el('span','tag model',applied?'已应用':!i?'当前最优':state==='仅建议'?'推荐':'证据得分最高'));
      ul.append(li);
    });
    sec.append(ul);
  }
  function placementRow(p){
    const li=el('li');
    const tag=el('span','tag'+(p.location==='desktop'?' model':''),LOCATION_NAMES[p.location]??String(p.location));
    li.append(el('strong','',p.title||p.nodeId),el('small','',`${AGENT_NAMES[p.agent]??p.agent??'—'} · ${p.lane??'—'}`),tag);
    return li;
  }
  function paintPreview(s,body,actions){
    const p=s.preview,placements=Array.isArray(p.placements)?p.placements:[];
    const grid=el('div','insp-grid');
    grid.append(
      kv('本次模式',VISIBILITY_META[p.visibility]?.name??String(p.visibility)),
      kv('本次自主权',`${p.trustLevel??'—'}${s.trustMode==='once'?'（仅本次）':'（沿用）'}`),
      kv('目标项目',p.repoPath??s.repoPath),
      kv('桌面项目',p.desktopProjectId??'未绑定'),
    );
    body.append(grid);
    const codex=placements.filter(x=>x.agent==='codex'),others=placements.filter(x=>x.agent!=='codex');
    const sec1=section(`Codex 节点位置（逐节点，共 ${codex.length} 个）`);
    if(codex.length){const ul=el('ul','launch-place');ul.append(...codex.map(placementRow));sec1.append(ul)}
    else sec1.append(el('small','','本次阵型没有 Codex 节点，可见性选择不影响任何节点。'));
    body.append(sec1);
    if(others.length){
      const sec2=section('非 Codex 节点（单列说明）');
      sec2.append(el('small','','可见性只作用于 Codex 节点；以下节点由其他代理、宿主或你本人执行，保持原有位置，不会被放到 Codex 桌面。'));
      const ul=el('ul','launch-place');ul.append(...others.map(placementRow));sec2.append(ul);
      body.append(sec2);
    }
    paintRecPreview(s,body);
    for(const b of confirmBlockers(s))body.append(callout('err',b));
    body.append(el('small','','登记不会派活；完成后请回宿主聊天，由主控发起派活。'));
    const back=btn('返回修改','ghost',()=>{s.phase='settings';s.notice=null;render()},'launch-back');
    back.disabled=s.busy;
    const ok=btn(s.phase==='starting'?'正在登记…':'确认登记（不派活）','primary',()=>void confirmStart(),'launch-confirm');
    ok.disabled=s.busy||confirmBlockers(s).length>0;
    actions.append(back,ok);
  }
  function render(){
    const s=st;
    if(!s||!dlg)return;
    refs=null;
    const focused=dlg.contains(document.activeElement)?document.activeElement:null;
    const focusKey=focused?.dataset?.focusKey??null;
    const sel=focusKey==='launch-conv'?[focused.selectionStart,focused.selectionEnd]:null;
    const title=el('h3','',s.phase==='settings'?'本次设置并启动':'确认登记本次运行');
    title.id='launchTitle';
    const body=el('div','launch-body');
    body.append(callout('warn','仅作用于本次运行，不修改预设与已保存设置。工作台只登记运行，实际派活回到宿主由主控发起；流程彩排本身不会派活。'));
    const ctx=el('div','insp-grid');
    ctx.append(kv('目标项目',s.repoPath?(s.projectLabel?`${s.projectLabel} · ${s.repoPath}`:s.repoPath):'未选择'),kv('目标',s.goal||'（空）'));
    if(s.phase!=='settings')ctx.append(kv('绑定宿主会话',s.previewArgs?.conversationId||s.conversationId||'未填写'));
    body.append(ctx);
    const actions=el('div','dlg-actions');
    const cancel=btn(s.saved?'关闭':'取消','ghost',()=>close(),'launch-cancel');
    cancel.disabled=s.busy&&s.phase==='starting';
    actions.append(cancel);
    if(s.phase==='settings')paintSettings(s,body,actions);else paintPreview(s,body,actions);
    if(s.notice){const n=callout(s.notice.tone,s.notice.text);body.append(n);if(refs)refs.notice=n}
    dlg.replaceChildren(title,body,actions);
    const target=(focusKey&&[...dlg.querySelectorAll('[data-focus-key]')].find(x=>x.dataset.focusKey===focusKey&&!x.disabled))
      ||(!s.conversationId&&dlg.querySelector('[data-focus-key="launch-conv"]:not(:disabled)'))
      ||dlg.querySelector('[data-focus-key="launch-confirm"]:not(:disabled),[data-focus-key="launch-preview"]:not(:disabled)')||cancel;
    target.focus();
    if(sel&&target.dataset.focusKey==='launch-conv'){try{target.setSelectionRange(sel[0],sel[1])}catch{/* 部分输入类型不支持选区 */}}
  }
  // 项目切换或重置：即使正在登记也立即丢弃弹窗与全部迟到响应，不显示旧会话的成功或错误。
  function reset(){
    if(!st)return;
    const wasStarting=st.phase==='starting';
    close(true);
    if(wasStarting)message('项目已切换，上一次登记请求的结果不再显示。请在监控页「工作流」历史中核对是否已登记。',true);
  }
  return {open,reset,isOpen:()=>Boolean(st)};
}
