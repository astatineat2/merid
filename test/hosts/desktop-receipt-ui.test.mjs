import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as next} from 'node:timers/promises';
import {createReceiptView} from '../../hosts/mcp-app/src/desktop-receipt.js';

class Element {
  constructor(tag){this.tag=tag;this.children=[];this.textContent=''}
  append(...children){this.children.push(...children)}
  setAttribute(k,v){this[k]=v}
  addEventListener(name,fn){this[name]=fn}
  all(){return [this,...this.children.flatMap(c=>c.all())]}
}
const ok={jobId:'j',turnId:'t',method:'create_thread',dispatch:'blocked',receipt:'matched',
  model:'actual',effort:'high',prompt:'<img src=x>',answer:'verified text',checkedAt:101000};
function setup(t,available=true){
  const prev=globalThis.document;
  globalThis.document={createElement:tag=>new Element(tag)};
  t.after(()=>{if(prev)globalThis.document=prev;else delete globalThis.document});
  const run={repoPath:'repo',conversationId:'c',runId:'r'};
  const step={nodeId:'backend',status:'degraded',observedModel:'archived',desktopBinding:{
    threadId:'thread',jobId:'j',turnId:'t',status:'answered',role:'development'}};
  const requests=[];
  const view=createReceiptView({can:()=>available,api:(name,args)=>new Promise((resolve,reject)=>{
    requests.push({name,args,resolve,reject});
  })});
  let box;
  function paint(){box=new Element('div');view.render(box,run,step,paint)}
  paint();
  return {view,step,run,requests,paint,text:()=>box.all().map(e=>e.textContent).join(' '),
    button:label=>box.all().find(e=>e.tag==='button'&&e.textContent===label)};
}
test('receipt uses desktop binding, is opt-in, coalesces clicks and clears body on retry',async t=>{
  const f=setup(t);
  assert.match(f.text(),/archived/);assert.equal(f.requests.length,0);
  const button=f.button('核验回执');button.click();button.click();await next();
  assert.equal(f.button('核验中…')['aria-disabled'],'true');
  assert.equal(f.requests.length,1);const [q]=f.requests;
  assert.equal(q.name,'desktop_receipt');assert.deepEqual(q.args,{...f.run,nodeId:'backend',jobId:'j',turnId:'t'});
  q.resolve(ok);await next();f.paint();
  assert.match(f.text(),/回执匹配/);assert.match(f.text(),/actual/);assert.match(f.text(),/<img src=x>/);
  f.button('重新核验').click();assert.doesNotMatch(f.text(),/verified text/);await next();
  f.requests[1].reject(Error('sensitive'));await next();
  assert.match(f.text(),/待核/);assert.doesNotMatch(f.text(),/sensitive|verified text/);
});
test('wrong task, turn, dispatch or partial response cannot render text',async t=>{
  const f=setup(t);
  for(const diff of [{jobId:'k'},{turnId:'other'},{dispatch:'allowed'},{method:['create_thread']},
    {prompt:''},{effort:null},{checkedAt:NaN},{receipt:'unverified',reason:'history'}]){
    f.button('核验回执').click();await next();f.requests.at(-1).resolve({...ok,...diff});await next();
    assert.match(f.text(),/待核/);assert.doesNotMatch(f.text(),/verified text/);f.button('收起').click();
  }
});
test('ignore late success after close, project reset or task replacement',async t=>{
  const f=setup(t);
  for(const change of [()=>f.button('收起').click(),()=>f.view.reset(),()=>f.step.desktopBinding.jobId='next']){
    f.button('核验回执').click();await next();change();f.paint();
    f.requests.at(-1).resolve(ok);await next();assert.doesNotMatch(f.text(),/verified text/);
  }
});
test('no request or button for unavailable capability or non-development nodes',t=>{
  const f=setup(t,false);assert.equal(f.button('核验回执'),undefined);
  const g=setup(t);g.step.desktopBinding.role='review';g.paint();
  assert.equal(g.button('核验回执'),undefined);
});

test('collapse and reopen coalesces the pending receipt, remaining closed discards it',async t=>{
  const f=setup(t);
  f.button('核验回执').click();await next();f.button('收起').click();
  f.button('核验回执').click();await next();assert.equal(f.requests.length,1);
  f.requests[0].resolve(ok);await next();assert.match(f.text(),/verified text/);
  f.button('重新核验').click();await next();f.button('收起').click();
  f.requests[1].resolve(ok);await next();f.paint();assert.doesNotMatch(f.text(),/verified text/);
  assert.ok(f.button('核验回执'));
});
test('changed or removed receipt never resurfaces when a prior version returns',async t=>{
  const f=setup(t);
  f.run.steps=[f.step];f.run.version=1;
  const sync=()=>{f.view.sync([f.run]);f.paint()};
  for(const change of [()=>f.run.version++,()=>f.step.desktopBinding.headDigest='changed',
    ()=>f.run.steps=[],()=>f.step.desktopBinding.role='review']){
    const restore=()=>{f.run.version=1;f.run.steps=[f.step];delete f.step.desktopBinding.headDigest;
      f.step.desktopBinding.role='development';sync()};
    for(const pending of [false,true]){
      sync();f.button('核验回执').click();await next();
      const q=f.requests.at(-1);
      if(!pending){q.resolve(ok);await next();sync();assert.match(f.text(),/verified text/)}
      change();sync();restore();
      if(pending){q.resolve(ok);await next();f.paint()}
      assert.doesNotMatch(f.text(),/verified text/);assert.ok(f.button('核验回执'));
    }
  }
});
test('host rejection offers guidance without retry advice or leaked content',async t=>{
  const f=setup(t);f.button('核验回执').click();await next();
  f.requests[0].resolve({...ok,receipt:'unverified',reason:'host_required'});await next();
  assert.match(f.text(),/待核.*桌面主控/);assert.doesNotMatch(f.text(),/手动重试|verified text/);
});

test('same workbench shows native verification and keeps unverified replies hidden',async t=>{
  const f=setup(t);
  for(const [response,label,body] of [
    [{...ok,verification:'verified',nativeToolCallVerified:true},/已核验.*原生.*工具回执/,true],
    [{...ok,receipt:'unverified',verification:'insufficient_evidence',reason:'tool_receipt'},/证据不足/,false],
    [{...ok,receipt:'unverified',verification:'target_mismatch',reason:'tool_target'},/目标不匹配/,false],
    [{...ok,verification:'verified'},/待核/,false],
  ]){
    f.button('核验回执').click();await next();f.requests.at(-1).resolve(response);await next();
    assert.match(f.text(),label);
    assert.equal(f.text().includes('verified text'),body);
    f.button('收起').click();
  }
});

test('reset before the microtask and detached buttons cannot request old scope',async t=>{
  const f=setup(t),old=f.button('核验回执');
  old.click();f.view.reset();f.paint();old.click();await next();
  assert.equal(f.requests.length,0);
  f.button('核验回执').click();await next();assert.equal(f.requests.length,1);
});
