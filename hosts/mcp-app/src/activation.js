// A trusted, opt-in standalone host can ask this page for a *fresh* release receipt.
// The regular web console, MCP embeds and DSH have no receiver installed.
export function mountActivation({inspect,guard,view}){
  const connect=window.warpActivation;
  if(typeof connect!=='function'||window.parent===window)return;
  let busy=false;
  connect(view,async()=>{
    if(busy)return {reason:'busy'};
    busy=true;
    try{
      const before=guard();
      if(before)return {reason:before};
      const receipt=await inspect();
      const after=guard();
      if(after)return {reason:after};
      return {receipt};
    }catch(e){return {reason:['busy','multiple'].includes(e.message)?e.message:'offline'};}
    finally{busy=false;}
  });
}
