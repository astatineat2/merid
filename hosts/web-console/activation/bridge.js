// Injected only by the isolated launcher, with the exact loopback parent origin.
(()=>{
  const origin='__ACTIVATION_HOST__';
  let view,inspect,connected=false;
  window.warpActivation=(id,fn)=>{view=id;inspect=fn};
  function connect(event){
    if(connected||event.origin!==origin||event.source!==parent||event.data!=='warp:connect'||event.ports.length!==1)return;
    connected=true;
    window.removeEventListener('message',connect);
    const port=event.ports[0];
    let waiting=false;
    const button=document.getElementById('releaseUpdate');
    const upgradable=new URLSearchParams(location.search).get('activate')==='1';
    function refresh(){
      const disabled=waiting||!upgradable;
      if(button.disabled!==disabled)button.disabled=disabled;
      button.textContent=!upgradable?'已是目标版本':waiting?'等待切换':'统一更新';
      button.title='只在当前隔离标签页切换版本';
    }
    port.onmessage=async({data})=>{
      if(typeof data?.waiting==='boolean'){waiting=data.waiting;refresh();return;}
      if(typeof data?.nonce!=='string')return;
      const answer=inspect?await inspect():{reason:'offline'};
      port.postMessage({nonce:data.nonce,...answer});
    };
    const chips=document.getElementById('releaseChips');
    const ready=()=>{
      if(!chips.childElementCount||!view)return;
      observer.disconnect();port.postMessage({ready:true,view});
    };
    const observer=new MutationObserver(ready);
    observer.observe(chips,{childList:true});ready();
    new MutationObserver(refresh).observe(button,{attributes:true,attributeFilter:['disabled']});
    refresh();
    button.onclick=()=>{if(upgradable&&!waiting)port.postMessage({request:true})};
  }
  window.addEventListener('message',connect);
})();
