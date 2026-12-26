// One transition belongs to one tab. Never accept a generic health probe as its acknowledgement.
const same=(a,b)=>a?.version===b?.version&&a?.build===b?.build;
const id=v=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
export function blocked(response,expected,now=Date.now()){
  if(response?.reason)return response.reason;
  const r=response?.receipt;
  if(!expected||!r||r.entry!=='web'||r.probe!==false||!id(r.view)||!id(r.instance)||
    r.instance!==expected.instance||(expected.view&&r.view!==expected.view))return 'identity';
  if(!Number.isSafeInteger(r.at)||r.at>now+500||now-r.at>5000)return 'stale';
  if(!/^\d+\.\d+\.\d+$/.test(expected.version)||!/^[a-f0-9]{64}$/.test(expected.build)||
    ![r.disk,r.service,r.panel].every(item=>same(item,expected)))return 'build';
  if(r.checked!==true||r.state!=='已生效')return 'workflow';
  if(r.draft!==false)return 'draft';
  if(r.jobs!==0)return 'tasks';
  return null;
}

export async function transfer({source,destination,prepare,active,freeze,clock=Date.now}){
  const check=async (page,expected)=>{
    if(!active())throw Error('cancelled');
    const answer=await page.inspect();
    if(!active())throw Error('cancelled');
    const reason=blocked(answer,expected,clock());
    if(reason)throw Error(reason);
    return answer.receipt;
  };
  let target,complete=false;
  try{
    if(!id(source.identity.view))throw Error('identity');
    await check(source,source.identity);
    target=await prepare();
    // The launcher pins the service independently of the panel's claims.
    const pinned={...destination,instance:target.identity.instance,view:target.identity.view};
    if(!id(pinned.view)||pinned.instance===source.identity.instance||pinned.view===source.identity.view||
       (destination.instance&&destination.instance!==pinned.instance))throw Error('identity');
    await check(target,pinned);
    // Check before making the frame inert: blur can reset an invalid input.
    await check(source,source.identity);
    // Freeze both views only during final inspection. Keep the original alive until confirmation.
    freeze(true);
    const old=await check(source,source.identity);
    const ready=await check(target,pinned);
    if(!active()||clock()-Math.min(old.at,ready.at)>5000)throw Error('stale');
    target.identity=pinned;
    complete=true;
    return target;
  }finally{
    if(!complete){target?.dispose();freeze(false);}
  }
}
