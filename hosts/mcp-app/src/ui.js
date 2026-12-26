// Shared, DOM-safe presentation helpers (textContent only).
const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e};

/** 820 -> "820ms" · 56394 -> "56.4 秒" · 112231 -> "1 分 52 秒" · 3723000 -> "1 小时 2 分" */
export function fmtDuration(ms){
  if(ms==null||ms==='')return '—';
  const n=Number(ms);if(!Number.isFinite(n)||n<0)return '—';
  if(n<1000)return `${Math.round(n)}ms`;
  const tenths=Math.round(n/100);
  if(tenths<600)return `${(tenths/10).toFixed(1)} 秒`;
  const total=Math.round(n/1000);
  if(total<3600){const m=Math.floor(total/60),s=total%60;return s?`${m} 分 ${s} 秒`:`${m} 分`}
  const h=Math.floor(total/3600),m=Math.floor(total%3600/60);return m?`${h} 小时 ${m} 分`:`${h} 小时`;
}
export const fmtInt=n=>n==null||n===''||!Number.isFinite(Number(n))?'—':Number(n).toLocaleString('zh-CN');
export const fmtTime=t=>t?new Date(t).toLocaleString('zh-CN',{hour12:false,month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'}):'—';

export function emptyState(title,hint){const e=el('div','empty');e.append(el('strong',null,title));if(hint)e.append(el('small',null,hint));return e}

const STATUS={running:['运行中','run'],in_progress:['运行中','run'],started:['运行中','run'],queued:['排队中','muted'],pending:['排队中','muted'],
  answered:['已完成','ok'],completed:['已完成','ok'],done:['已完成','ok'],succeeded:['成功','ok'],success:['成功','ok'],
  failed:['失败','bad'],error:['出错','bad'],timeout:['超时','bad'],timed_out:['超时','bad'],
  cancelled:['已取消','muted'],canceled:['已取消','muted'],interrupted:['已中断','muted']};
export function statusPill(status){const [text,tone]=STATUS[String(status??'').toLowerCase()]??[status??'—','muted'];return el('span','pill '+tone,String(text))}

export async function copyTextWithFallback(text,{api,message,title='手动复制',okText='已复制'}={}){
  let copied=false;
  try {
    await navigator.clipboard.writeText(text);
    copied=true;
  } catch {
    if(api && text.length<=16384){
      try { copied=(await api('copy_clipboard',{text}))?.copied===true; } catch {}
    }
  }
  if(copied){message?.(okText);return true}
  const dialog=el('dialog','manual-copy'),area=el('textarea'),close=el('button',null,'关闭');
  const dismiss=()=>typeof dialog.close==='function'?dialog.close():dialog.remove();
  area.value=text;area.readOnly=true;area.rows=6;area.onfocus=()=>area.select();
  close.type='button';close.onclick=dismiss;dialog.onclose=()=>dialog.remove();
  dialog.onclick=e=>{if(e.target===dialog)dismiss()};
  dialog.append(el('h3',null,title),el('p',null,'自动复制未成功，请按 Ctrl+C 或 Cmd+C 复制。'),area,close);
  document.body.append(dialog);
  if(typeof dialog.showModal==='function')dialog.showModal();else dialog.setAttribute('open','');
  area.focus();area.select();
  return false;
}
export async function copyChatCommand(text,api){
  return await copyTextWithFallback(text,{api,title:'复制聊天指令'})?'已复制指令，回聊天框粘贴发送即可':'请在弹窗中复制指令';
}
