import {randomUUID} from 'node:crypto';
import {mkdir,readFile,readdir,rename,writeFile,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import stamp from './build.json' with {type:'json'};
import {entries,rowsFor,validBuild} from './release-status.mjs';
import {inspectRelease} from './release-inspect.mjs';

const uuid=v=>typeof v==='string'&&/^[a-f0-9-]{36}$/.test(v);
const service=Object.freeze({...stamp});
const ttl=120000;
const json=async f=>JSON.parse((await readFile(f,'utf8')).replace(/^\uFEFF/,''));
export async function diskBuild(root){
  const marker=await json(join(root,'core/build.json')).catch(()=>null);
  const standalone=()=>validBuild(marker)?{version:marker.version,build:marker.build,channel:marker.channel??'single-dir'}:null;
  if(marker?.channel==='public')return standalone();
  try{
    const release=await json(join(root,'..','版本.json'));
    // A downgrade to a pre-stamp version still has the signed-off Git tree.
    if(!release.build&&/^[a-f0-9]{40}$/.test(release.tree??''))return {version:release.version,build:release.tree};
    if(!marker)return null;
    if(!validBuild(release)||!validBuild(marker)||release.version!==marker.version||release.build!==marker.build)return {conflict:true};
    return {version:release.version,build:release.build};
  }catch(error){return error.code==='ENOENT'?standalone():null;}
}
export function identifyHost(info,entry=process.env.WARP_ENTRY){
  if(info?.kind==='codex')return ['codex','legacy'].includes(entry)?entry:'unknown';
  if(['antigravity','claude'].includes(info?.kind))return info.kind;
  return /^dsh(?:$|[ -])/i.test(info?.rawName??'')?'dsh':'unknown';
}
function clean(x,now){
  if(!x||!uuid(x.instance)||!(Object.hasOwn(entries,x.entry)||x.entry==='unknown')||
     !validBuild(x.service)||!Number.isSafeInteger(x.at)||x.at>now||x.at<now-86400000)return;
  const build=b=>({version:b.version,build:b.build});
  return {entry:x.entry,instance:x.instance,view:uuid(x.view)?x.view:null,
    at:x.at,expired:now-x.at>ttl,service:build(x.service),panel:validBuild(x.panel)?build(x.panel):null,
    ...(['antigravity','codex','legacy'].includes(x.entry)&&uuid(x.connection)&&uuid(x.view)&&x.panelReused===true?{panelReused:true}:{}),
    refreshable:x.refreshable===true,
    ...(uuid(x.connection)?{connection:x.connection,managed:true,closed:x.closed===true,
      transition:['waiting','panel','failed','switched','restart'].includes(x.transition)?x.transition:null}:{}),
    ...(['antigravity','codex','legacy'].includes(x.entry)&&uuid(x.view)&&typeof x.workflowReady==='boolean'?{workflowReady:x.workflowReady}:{}),
    replies:Array.isArray(x.replies)?x.replies.filter(a=>uuid(a?.id)&&['checked','loaded','cached','held','error'].includes(a.state)&&
      Number.isSafeInteger(a.until)&&a.until>now&&a.until<=now+30000).slice(-16).map(({id,state,until,answeredAt})=>({id,state,until,
        ...(Number.isSafeInteger(answeredAt)&&answeredAt<=x.at&&answeredAt>=until-25000?{answeredAt}:{})})):[],
    draft:typeof x.draft==='boolean'?x.draft:null,jobs:Number.isSafeInteger(x.jobs)?x.jobs:null,
    failed:x.failed===true,checked:x.checked===true,codeChanged:x.codeChanged===true,probe:x.probe===true};
}
export function releaseWatch({home,root,probe=false}){
  const dir=join(home,'release-status'),instance=randomUUID();
  let scan,flight,link,stopped=false;
  const file=join(dir,instance+'.json');
  const attach=connection=>{if(!probe&&uuid(connection))link=connection};
  async function close(){
    if(!link||stopped)return;
    stopped=true;
    await pending;
    const last=await json(file).catch(()=>null);
    if(last?.instance!==instance||last.connection!==link)return;
    const tmp=file+'.'+randomUUID()+'.tmp';
    await writeFile(tmp,JSON.stringify({...last,closed:true,at:Date.now()}),{flag:'wx',mode:0o600});
    await rename(tmp,file);
  }
  const inventory=(disk,force)=>{
    if(probe||!validBuild(disk))return;
    if(flight)return flight;
    if(!force&&scan?.build===disk.build&&Date.now()-scan.at<(scan.timedOut?15000:300000))return scan;
    flight=inspectRelease(root,disk).then(info=>scan={...info,build:disk.build}).catch(()=>null).finally(()=>{flight=null});
    return flight;
  };
  const read=async now=>{
    const names=(await readdir(dir)).filter(f=>/^[a-f0-9-]{36}(?:_[a-f0-9-]{36})?\.json$/.test(f));
    const rows=[];
    // Bounded parallelism for large historical directories.
    let i=0;
    await Promise.all(Array.from({length:Math.min(names.length,12)},async()=>{
     while(i<names.length){
      const f=names[i++];
      try{
        const path=join(dir,f),raw=await json(path),row=clean(raw,Math.max(now,Date.now()));
        if(row&&f===row.instance+(row.view?'_'+row.view:'')+'.json')rows.push(row);
        else if(raw?.at<now-86400000&&uuid(raw.instance)&&validBuild(raw.service)&&
          f===raw.instance+(uuid(raw.view)?'_'+raw.view:'')+'.json'){
          // Only expire our own dated status receipts, never tasks or drafts.
          const latest=await json(path);
          if(latest.at===raw.at&&latest.instance===raw.instance)await unlink(path);
        }
      }catch{/* Ignore incomplete records. */}
     }
    }));
    return rows;
  };
  // A ticket names one original service and view. Never carry configuration or commands.
  const ticket=/^([a-f0-9-]{36})_([a-f0-9-]{36})_(check|reload)_([a-f0-9-]{36})_(\d{13})[.]req$/;
  async function poll(view){
    if(!uuid(view))throw Error('无效的面板');
    const now=Date.now(),requests=[];
    for(const f of await readdir(dir)){
      const m=ticket.exec(f);
      if(!m)continue;
      const [,owner,target,kind,id,end]=m,until=Number(end);
      if(until<=now){await unlink(join(dir,f)).catch(()=>{});continue;}
      if(owner===instance&&target===view&&until<=now+20000)requests.push({id,kind,until});
    }
    return requests.slice(0,16);
  }
  async function check({entry,view,panel,draft,jobs,workflowReady,panelReused,refreshable=false,historyPage,request,replies,transition,beat=false,checked=false,failed=false,codeChanged=false}){
    if(stopped)throw Error("closed");
    if(view!=null&&(!uuid(view)||!validBuild(panel)||typeof draft!=='boolean'))throw Error('无效的面板版本回执');
    const current=clean({instance,entry,view,panel,draft,jobs,service,connection:link,transition,panelReused,refreshable,replies,workflowReady,checked,failed,at:Date.now(),probe,codeChanged},Date.now());
    if(!current)throw Error('无效的入口标识');
    const disk=await diskBuild(root);
    const start=request==='start';
    const checking=view?inventory(disk,start||request==='all'):undefined;
    let others=[],partial=false;
    try{
      await mkdir(dir,{recursive:true});
      const dest=join(dir,instance+(view?'_'+view:'')+'.json'),tmp=dest+'.'+randomUUID()+'.tmp';
      if(beat&&link&&!view){
        const prior=await json(dest).catch(()=>null);
        current.replies=clean(prior,Date.now())?.replies??[];
        for(const {id,until,kind} of await poll(instance))if(kind==="check"&&!current.replies.some(r=>r.id===id))current.replies.push({id,until:until+5000,state:failed||!checked?'error':'checked',answeredAt:current.at});
        current.replies=current.replies.slice(-16);
      }else if(current.replies.length){
        const prior=await json(dest).catch(()=>null);
        const tickets=await poll(view).catch(()=>[]);
        for(const r of current.replies){
          delete r.answeredAt;
          const previous=Array.isArray(prior?.replies)&&prior.replies.find(p=>p?.id===r.id&&p.until===r.until&&p.state===r.state);
          const time=previous?.answeredAt;
          if(Number.isSafeInteger(time)&&time>=r.until-25000&&time<=current.at)r.answeredAt=time;
          else if(tickets.some(t=>t.id===r.id&&t.until+5000===r.until))r.answeredAt=current.at;
        }
      }
      await writeFile(tmp,JSON.stringify(current),{mode:0o600,flag:'wx'});
      await rename(tmp,dest);
      if(beat)return {instance,disk,checked,failed,entry,service};
      others=(await read(Date.now())).filter(x=>x.instance!==instance||x.view!==current.view);
    }catch{partial=true;}
    const all=[current,...others.sort((a,b)=>b.at-a.at||(a.instance+a.view).localeCompare(b.instance+b.view))];
    const retired=new Set(all.filter(x=>x.closed||(x.managed&&!x.view&&Date.now()-x.at>60000)).map(x=>x.instance));
    for(const x of all)if(x!==current&&retired.has(x.instance))x.expired=true;
    const views=new Set(all.filter(x=>x.view&&!x.expired&&!x.probe).map(x=>x.instance+x.entry));
    // Once a panel has checked in, omit only its duplicate service-only heartbeat.
    const records=all.filter(x=>x===current||x.view||!views.has(x.instance+x.entry)||x.failed||x.codeChanged);
    let sent;
    if(request){
      if(!view||partial||probe)throw Error('无法向原窗口发送请求');
      const kind=start||request==='all'?'check':'reload';
      const targets=records.filter(x=>x.refreshable&&!x.expired&&!x.probe&&x.view&&
        (kind==='check'?x!==current:request===x.instance+'_'+x.view));
      if(kind==='reload'&&targets.length!==1)throw Error('窗口无响应或不支持刷新');
      const id=randomUUID(),until=Date.now()+20000;
      const delivered=[],unsent=[];
      for(const x of targets){
        const name=[x.instance,x.view,kind,id,until].join('_')+'.req';
        const target=x.instance+'_'+x.view;
        try{await writeFile(join(dir,name),'',{flag:'wx',mode:0o600});delivered.push(target);}
        catch{unsent.push(target);}
      }
      const unavailable=kind==='check'?records.filter(x=>x!==current&&x.view&&!x.probe&&!x.expired&&!x.refreshable).length:0;
      const services=[],unsentServices=[];
      if(kind==='check')for(const x of records){
        if(!x.managed||x.view||x.expired||x.probe||x.instance===instance)continue;
        const name=[x.instance,x.instance,kind,id,until].join('_')+'.req';
        try{await writeFile(join(dir,name),'',{flag:'wx',mode:0o600});services.push(x.instance)}
        catch{unsentServices.push(x.instance)}
      }
      sent={id,until,targets:delivered,unsent,unavailable,services,...(unsentServices.length?{unsentServices}:{})};
    }
    const registered=await checking;
    const startup=start?await (await import('./start-check.mjs')).startChecks({root,home,disk,registered,records}):undefined;
    const history={},visible=[],page=Number.isSafeInteger(historyPage)&&historyPage>=0&&historyPage<=100000?historyPage:null;
    for(const x of records){
      if(x===current||(!x.expired&&!x.probe)){visible.push(x);continue}
      const h=history[x.entry]??={count:0,tests:0,latest:[]};
      x.probe?h.tests++:h.count++;
      if(page!==null&&h.count+h.tests>page*10&&h.latest.length<10)h.latest.push({at:x.at,version:x.service.version,probe:x.probe});
    }
    return {disk,instance,view:current.view,partial,sent,registered,...(startup?{startup}:{}),history,historyPage:page,rows:rowsFor(disk,visible)};
  }
  let pending=Promise.resolve();
  return {poll,attach,close,instance,async retire(view){
    if(!uuid(view))return;
    await pending;
    const dest=join(dir,instance+'_'+view+'.json');
    await unlink(dest).catch(()=>{});
  },check(input){
    const next=pending.then(()=>check(input));
    pending=next.catch(()=>{});
    return next;
  }};
}
