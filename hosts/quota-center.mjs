import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {readJson,atomicJson,withLock} from '../core/task-store.mjs';
import {periods,manual,pull} from './quota-sources.mjs';

const errors={subscription:'接口未提供订阅周期额度，请保留手动记录',pingKey:'请使用 PingCodes 的 Claude 分组 API Key',
  agyTimeout:'反重力登录验证或额度查询超时，请检查网络',agySignIn:'请先在反重力中登录',
  unconfigured:'备用额度助手未配置，请在本地配置中启用并指定任务名和结果路径',
  helper:'备用助手未就绪，请检查本机计划任务',other:'本机登录的是其他账号，未更新',auth:'授权无效或无查询权限',cli:'未找到 Antigravity CLI',
  rate:'请求过于频繁，请稍后重试',format:'返回的额度字段不完整',vault:'本机授权已取消或不可用',network:'查询失败，请稍后重试'};
const ensure=(ok,msg='请检查账号及额度字段')=>{if(!ok)throw Object.assign(Error(msg),{status:400})};
function label(raw){
  ensure(typeof raw==='string'&&/^[\p{L}\p{N} .·（）()_-]{1,32}$/u.test(raw)&&raw.trim()&&!/^(sk-|eyJ)/i.test(raw.trim()),'请输入 1–32 字的账号别名，不要填写凭证');
  return raw.trim();
}
const active=new Map();
// Secondary is derived from the ordered AGY entries, never from an alias or a browser flag.
function secondary(rows,id){
  const cards=rows.filter(r=>r.provider==='agy');
  return cards.length>1&&cards[1].id===id;
}
const valid=m=>Number.isInteger(m)&&(m===0||m>=5&&m<=1440);
const minutes=r=>valid(r.minutes)?r.minutes:30;
const paused=r=>(r.failures||0)>=3;
export function quotaCenter(rt,{now=Date.now,fetchOne=pull}={}){
  const file=join(rt.home,'quota-accounts.json');
  const load=()=>readJson(file,[]);
  const list=async()=>{
    const rows=await load();
    return {accounts:rows.map(r=>{
      const {id,name,provider,plans,at,error,auto,attempt}=r;
      return {id,name,provider,plans,at,error,auto,attempt,...(secondary(rows,id)
        ?{secondary:true,minutes:minutes(r),paused:paused(r)}
        :provider==='agy'&&error===errors.other?{paused:true}:{})};
    })};
  };
  const write=fn=>withLock(file+'.lock',async()=>{
    const rows=await load();fn(rows);await atomicJson(file,rows);
  });
  function find(rows,id){
    const r=rows.find(x=>x.id===id);
    ensure(r,'账号已移除，请刷新');return r;
  }
  async function sync(id,mode){
    const start=now(),old=find(await load(),id);
    const binding=mode==='bind';
    ensure(binding?['go','now','agy','ping'].includes(old.provider):old.auto,'该账号仅支持手动更新');
    ensure(!binding||!old.auto,'请先解除原绑定');
    const key=file+':'+id;
    if(active.has(key)){
      ensure(!binding,'正在刷新，请稍后绑定');return active.get(key);
    }
    const task=withLock(file+'.'+id+'.lock',async()=>{
      const snapshot=await load(),current=find(snapshot,id),backup=secondary(snapshot,id);
      ensure(current.revision===old.revision||!binding&&current.auto&&current.identity===old.identity,'账号已变更，请重试');
      if(binding&&current.auto)return;
      const period=backup?minutes(current):5;
      if(mode==='due'&&(!period||backup&&paused(current)))return;
      if(!binding&&start-current.attempt<(mode==='due'?period*60000:3000))return;
      let result;
      try{
        result=await fetchOne(rt,{...(binding?{id,provider:current.provider}:current),secondary:backup},now);
        if(current.identity&&result.identity!==current.identity)throw {reason:'other'};
      }catch(e){
        const error=Object.hasOwn(errors,e.reason)?errors[e.reason]:errors.network;
        if(binding)throw Object.assign(Error(error),{status:400});
        await write(rows=>{
          const r=find(rows,id);
          if(r.revision===current.revision&&secondary(rows,id)===backup){
            Object.assign(r,{error,attempt:now()});
            if(backup)r.failures=Math.min(3,(r.failures||0)+1);
          }
        });return;
      }
      await write(rows=>{
        const r=find(rows,id);
        ensure(r.revision===current.revision&&secondary(rows,id)===backup,'账号已变更，忽略旧结果');
        if(result.identity)ensure(!rows.some(x=>x.id!==id&&x.identity===result.identity),'当前 Antigravity 账号已经绑定，请先切换登录');
        const at=now();
        delete r.failures;
        Object.assign(r,result,{auto:true,at,attempt:at,error:null,revision:randomUUID()});
      });
    },{waitMs:40000});
    active.set(key,task);
    try{await task}finally{active.delete(key)}
  }
  async function change({acknowledged,method,id,pool,snapshot}){
    ensure(acknowledged===true,'请确认订阅操作');
    if(['refresh','due','bind'].includes(method))await sync(id,method);
    else await write(rows=>{
      if(method==='add'||method==='rename'){
        const name=label(pool?.name);
        const provider=method==='add'?pool.provider:find(rows,id).provider;
        ensure(Object.hasOwn(periods,provider)&&typeof provider==='string');
        ensure(!rows.some(r=>r.provider===provider&&r.name===name&&(method==='add'||r.id!==id)),'账号名称重复');
        if(method==='rename')find(rows,id).name=name;
        else{
          ensure(rows.length<12,'最多可添加 12 个账号');
          ensure(provider!=='agy'||rows.filter(x=>x.provider==='agy').length<2,'反重力支持一个主账号和一个备用账号');
          rows.push({id:randomUUID(),name,provider,auto:false,plans:[],at:null,attempt:0,revision:randomUUID()});
        }
      }else{
        const r=find(rows,id);
        if(method==='schedule'){
          ensure(secondary(rows,id)&&valid(pool?.minutes),'请选择仅手动，或输入 5–1440 分钟');
          r.minutes=pool.minutes;
        }else if(method==='remove'){
          const removedPrimary=r.provider==='agy'&&!secondary(rows,id);
          rows.splice(rows.indexOf(r),1);
          if(r.provider==='agy')for(const item of rows.filter(x=>x.provider==='agy')){
            if(item.auto&&removedPrimary)item.error=errors.other;
            delete item.minutes;delete item.failures;item.revision=randomUUID();
          }
        }
        else if(method==='unbind'){
          delete r.sealed;delete r.identity;delete r.failures;
          Object.assign(r,{at:null,auto:false,error:null,attempt:0,plans:[],revision:randomUUID()});
        }else{
          ensure(method==='manual'&&!r.auto,'请先解除自动绑定');
          try{
            const plans=manual(r.provider,snapshot);
            Object.assign(r,{plans,at:now(),error:null,revision:randomUUID()});
          }catch{ensure(false,'请核对周期、用量、上限与日期')}
        }
      }
    });
    return list();
  }
  return {list,change};
}
export function registerCenter(rt,post){
  if(!rt.home)return;
  const center=quotaCenter(rt);
  post('quota_accounts',[],center.list);
  post('quota_change',['acknowledged','method','id','pool','snapshot'],center.change);
}
