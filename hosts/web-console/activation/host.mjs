import {transfer} from './switch.mjs';

const $=id=>document.getElementById(id);
const start=$('start'),cancel=$('cancel'),state=$('state'),stage=$('stage');
const messages={
  draft:'有未保存内容，已保留原页。结束编辑且没有改动时自动重试。',
  editing:'正在编辑，结束编辑后会自动重试。',busy:'面板忙碌，稍后自动重试。',
  tasks:'任务进行中，结束后会自动重试。',hidden:'返回此标签页后自动重试。',
  timeout:'等待超时，原页已保留。',cancelled:'已取消，原页已保留。',
  identity:'窗口或服务已变化，已停止切换。',stale:'回执已过期，已停止切换。',
  multiple:'同一服务还有其他窗口，请先核对。',offline:'未连接到工作台，已停止切换。',
  workflow:'工作流未通过检查，已停止切换。',build:'版本或构建不一致，已停止切换。'
};
function report(key,text=messages[key]){
  state.dataset.status=key;
  if(state.textContent!==text)state.textContent=text;
}
function timed(promise,ms,signal){
  return new Promise((resolve,reject)=>{
    const done=(fn,value)=>{
      clearTimeout(timer);signal.removeEventListener('abort',abort);fn(value);
    };
    const abort=()=>done(reject,Error('cancelled'));
    const timer=setTimeout(()=>done(reject,Error('timeout')),ms);
    signal.addEventListener('abort',abort,{once:true});
    if(signal.aborted)abort();
    promise.then(value=>done(resolve,value),error=>done(reject,error));
  });
}
async function request(name,signal,body){
  const response=await fetch(location.pathname+name,{method:'POST',signal,body:body&&JSON.stringify(body),headers:{'X-Window':'1'},redirect:'error'});
  if(!response.ok)throw Error('offline');
  return response.json();
}
let source,destination,attempt,finished=false,approval,expires;
async function openPage(spec,front,signal){
  const frame=document.createElement('iframe'),channel=new MessageChannel(),port=channel.port1;
  frame.title=front?'当前工作台':'新版工作台';
  frame.hidden=!front;frame.inert=!front;
  const identity={...spec.identity};
  let answer,loaded=false,disposed=false;
  const ready=new Promise(resolve=>{
    port.onmessage=({data})=>{
      if(disposed)return;
      if(data?.ready&&!loaded){
        loaded=true;identity.view=data.view;resolve();
      }else if(data?.request&&front)void activate();
      else if(answer&&data?.nonce===answer.nonce)answer.resolve(data);
    };
    frame.addEventListener('load',()=>{
      if(loaded||disposed)return;
      frame.contentWindow.postMessage('warp:connect',new URL(spec.url).origin,[channel.port2]);
    },{once:true});
  });
  function dispose(){
    disposed=true;port.close();frame.remove();
  }
  frame.src=spec.url;
  stage.append(frame);
  try{await timed(ready,7000,signal);}
  catch(e){if(!front)dispose();else port.close();throw e;}
  return {identity,frame,dispose,waiting:value=>port.postMessage({waiting:value}),async inspect(){
    // Use a different nonce even when retrying the same window after a timeout.
    const signal=attempt.signal,nonce=crypto.randomUUID();
    try{
      const reply=new Promise(resolve=>{answer={nonce,resolve};port.postMessage({nonce});});
      return await timed(reply,3500,signal);
    }finally{answer=undefined;}
  }};
}
function activate(){
  if(!source||attempt||finished||$('confirm').open)return;
  const label=x=>x.version+' · '+x.build.slice(0,8);
  $('pair').textContent=label(source.identity)+' → '+label(destination);
  $('confirm').showModal();
}
$('later').onclick=()=>$('confirm').close();
$('install').onclick=()=>{$('confirm').close();void install()};
async function install(){
  if(!source||attempt||finished)return;
  // Only a local dialog can start installation.
  attempt=new AbortController();
  const {signal}=attempt;
  const freeze=on=>{source.frame.inert=on;};
  start.hidden=true;cancel.hidden=false;source.waiting(true);
  let candidate;
  const active=()=>!signal.aborted&&!document.hidden&&source.frame.isConnected&&(!candidate||candidate.frame.isConnected);
  try{
    if(Date.now()>=expires){
      const updated=await request('renew/'+approval,signal);
      approval=updated.id;expires=updated.until;
    }
    while(!signal.aborted){
      if(Date.now()>=expires)throw Error('timeout');
      let prepared;candidate=undefined;
      try{
        if(document.hidden)throw Error('hidden');
        if(!['tasks','draft','busy','editing'].includes(state.dataset.status))report('checking','正在检查任务和草稿…');
        const next=await transfer({source,destination,active,freeze,prepare:async()=>{
          report('preparing','正在后台加载新版，仍可编辑原页…');
          const spec=await timed(request('prepare/'+approval,signal),30000,signal);
          prepared=spec.identity.instance;
          candidate=await openPage(spec,false,signal);
          return candidate;
        }});
        cancel.disabled=true;
        try{
          const accept=()=>request('ack/'+approval,AbortSignal.timeout(5000),{old:source.identity.view,next:next.identity.view});
          await accept().catch(accept);
        }catch(e){next.dispose();throw e}finally{cancel.disabled=false}
        next.frame.hidden=false;next.frame.inert=false;
        source.dispose();source=next;finished=true;
        $('version').textContent=next.identity.version;
        report('done','新版已在此标签页生效，工作流读取正常。');
        void request('complete').catch(()=>{});
        return;
      }catch(error){
        freeze(false);
        if(prepared)void request('discard/'+prepared).catch(()=>{});
        const reason=signal.aborted?'cancelled':document.hidden?'hidden':error.message;
        const key=Object.hasOwn(messages,reason)?reason:'offline';
        report(key);
        if(!['tasks','draft','editing','busy','hidden'].includes(key))return;
        await timed(new Promise(resolve=>setTimeout(resolve,1600)),2500,signal);
      }
    }
  }catch{report(signal.aborted?'cancelled':'timeout');}
  finally{
    attempt.abort();attempt=null;
    start.hidden=finished;cancel.hidden=true;
    if(!finished){source.waiting(false);start.textContent='重新尝试';}
  }
}
cancel.onclick=()=>attempt?.abort();
start.onclick=activate;
try{
  const signal=AbortSignal.timeout(15000);
  const initial=await request('source',signal);
  destination=initial.destination;approval=initial.approval;expires=initial.until;
  source=await openPage(initial,true,signal);
  $('version').textContent=source.identity.version+' → '+destination.version;
  report('ready','仅更新隔离副本，草稿和任务会暂缓切换。');
  start.disabled=false;
}catch{report('offline','原页未确认支持交接，已停止更新。');}
