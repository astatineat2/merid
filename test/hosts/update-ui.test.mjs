import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {badgeState,maskPreviewPrompt,mountUpdate,workloadSummary} from '../../hosts/mcp-app/src/update.js';

const root=resolve(import.meta.dirname,'../..');

function makeDom(){
  class Elem{
    constructor(tag){this.tagName=tag.toUpperCase();this.children=[];this.dataset={};this.attrs={};this.className='';this.textContent='';this.hidden=false;this.disabled=false;this.open=false;this.scrollTop=0;this.rect={width:80,height:28}}
    setAttribute(k,v){this.attrs[k]=String(v)}
    getAttribute(k){return this.attrs[k]??null}
    append(...nodes){for(const n of nodes)if(n)this.children.push(n)}
    replaceChildren(...nodes){this.children=[];this.append(...nodes)}
    showModal(){this.open=true}
    close(){this.open=false;this.onclose?.()}
    focus(){doc.activeElement=this}
    contains(el){if(el===this)return true;return this.children.some(c=>c instanceof Elem&&c.contains(el))}
    getBoundingClientRect(){return this.rect}
    find(pred){if(pred(this))return this;for(const c of this.children){if(c instanceof Elem){const m=c.find(pred);if(m)return m}}return null}
    querySelector(sel){
      if(sel.startsWith('#'))return this.find(e=>e.id===sel.slice(1));
      const m=/^\[data-upd-key="(.+)"\]$/.exec(sel);
      if(m)return this.find(e=>e.dataset.updKey===m[1]);
      return null;
    }
    textAll(){return [this.textContent,...this.children.map(c=>c instanceof Elem?c.textAll():String(c))].join(' ')}
  }
  const byId={updateBtn:new Elem('button'),updateDot:new Elem('i'),updateDialog:new Elem('dialog')};
  const listeners={doc:{},win:{}};
  const doc={
    hidden:false,activeElement:null,
    hasFocus:()=>true,
    contains:()=>true,
    createElement:tag=>new Elem(tag),
    addEventListener:(ev,fn)=>{(listeners.doc[ev]??=[]).push(fn)},
  };
  const win={addEventListener:(ev,fn)=>{(listeners.win[ev]??=[]).push(fn)}};
  return {doc,win,byId,listeners,$:id=>byId[id]};
}

async function withMockEnv(fn){
  const dom=makeDom();
  const prev={document:globalThis.document,window:globalThis.window,CSS:globalThis.CSS,getComputedStyle:globalThis.getComputedStyle};
  globalThis.document=dom.doc;
  globalThis.window=dom.win;
  globalThis.CSS={escape:s=>s};
  globalThis.getComputedStyle=()=>({visibility:'visible'});
  try{return await fn(dom)}
  finally{
    globalThis.document=prev.document;globalThis.window=prev.window;
    globalThis.CSS=prev.CSS;globalThis.getComputedStyle=prev.getComputedStyle;
  }
}

const sampleStatus=(workloadState='clear')=>({
  ok:true,schema:1,checking:false,
  local:{version:'0.2.0',channel:'public',kind:'public-ready',blockers:[],pathDisplay:'…\\merid'},
  remote:{state:'fresh',latest:{version:'0.2.1',tag:'v0.2.1',commit:'a'.repeat(40)},checkedAt:1700000000000,errorCode:null},
  relation:'newer',
  policy:{autoCheck:true,disabledBy:null,shouldAutoCheck:false,shouldAutoPrompt:false,skippedVersion:null,snoozedUntil:null},
  workload:{state:workloadState,activeCount:workloadState==='active'?1:0,jobCount:workloadState==='active'?1:0,workflowCount:0,uncertainCount:0,failedSources:[],checkedAt:1700000000000},
});
const sampleGuide=()=>({available:true,installPath:'D:\\tools\\merid',checkCommand:'check-cmd',updateCommand:'update-cmd',aiPrompt:'ai-prompt D:\\tools\\merid'});

test('badgeState prioritizes local drift over remote update and honors skipped/managed rules',()=>{
  const newer={local:{kind:'public-ready',version:'0.2.0'},relation:'newer',remote:{latest:{version:'0.2.1',tag:'v0.2.1'}},policy:{skippedVersion:null}};
  assert.equal(badgeState({drifted:true,status:newer}).tone,'drift');
  assert.equal(badgeState({drifted:false,status:newer}).tone,'update');
  assert.match(badgeState({drifted:false,status:newer}).label,/v0\.2\.1/);
  assert.equal(badgeState({drifted:false,status:{...newer,policy:{skippedVersion:'0.2.1'}}}).tone,'none');
  assert.equal(badgeState({drifted:false,status:{...newer,local:{kind:'managed',version:'5.9.0'}}}).tone,'none');
});

test('workloadSummary fails closed on missing or unrecognized states and never overclaims',()=>{
  const active=workloadSummary({state:'active',activeCount:3,jobCount:2,workflowCount:1});
  assert.equal(active.tone,'active');
  assert.match(active.title,/2 个任务、1 个编排/);
  for(const bad of [null,undefined,{},{state:'unknown'},{state:'future_state'}]){
    const unknown=workloadSummary(bad);
    assert.equal(unknown.tone,'unknown');
    assert.match(unknown.title,/无法确认/);
  }
  const clear=workloadSummary({state:'clear',activeCount:0});
  assert.equal(clear.tone,'clear');
  assert.match(clear.detail,/外部长任务/);
});

test('maskPreviewPrompt replaces raw, JSON-escaped, forward-slash paths and special $ patterns safely',()=>{
  const raw='C:\\Users\\Alice\\merid';
  const prompt=`目录 ${JSON.stringify(raw)} 原始 ${raw} 子路径 "${raw.replaceAll('\\','\\\\')}\\\\sub" 还有 C:/Users/Alice/merid`;
  const masked=maskPreviewPrompt(prompt,raw,'…\\$&merid');
  assert.doesNotMatch(masked,/Alice/);
  assert.ok(masked.includes('…\\$&merid'));
  const fallback=maskPreviewPrompt(prompt,raw,'');
  assert.doesNotMatch(fallback,/Alice/);
});

test('P1-A: guide survives status superseding, initial failure recovery and interleaved refresh; tabs & paths render',async()=>{
  await withMockEnv(async dom=>{
    const pendingGuide=Promise.withResolvers();
    let statusCalls=0,guideCalls=0;
    const api=async action=>{
      if(action==='update_status'){
        statusCalls++;
        if(statusCalls===1)throw Error('transient offline');
        return sampleStatus('clear');
      }
      if(action==='update_guide'){guideCalls++;return pendingGuide.promise}
      return {ok:true};
    };
    const ui=mountUpdate({$:dom.$,api,can:()=>true,message:()=>{},HELP:{flow:{title:'阵型指南',intro:'说明',bullets:['要点']}},openTab:()=>{},isBusyModal:()=>false});
    // 1. Initial open fails status; guide stays wanted and not falsely shown as unsupported
    await ui.open({focusTitle:true});
    assert.equal(guideCalls,0);
    assert.match(dom.byId.updateDialog.textAll(),/尚未加载更新指引/);
    // 2. Click recheck -> status succeeds and triggers update_guide
    const recheck=dom.byId.updateDialog.querySelector('[data-upd-key="recheck-workload"]');
    recheck.onclick();
    await new Promise(r=>setTimeout(r,15));
    assert.equal(guideCalls,1);
    assert.match(dom.byId.updateDialog.textAll(),/正在加载更新指引/);
    // 3. Interleave another status refresh while update_guide is still pending
    const manualRefresh=dom.byId.updateDialog.querySelector('[data-upd-key="tab-update"]');
    manualRefresh.onclick();
    // Resolve guide now -> must populate guide and clear loadingGuide
    pendingGuide.resolve(sampleGuide());
    await new Promise(r=>setTimeout(r,15));
    assert.ok(dom.byId.updateDialog.querySelector('[data-upd-key="copy-ai"]'));
    // Switch to manual path and help tab
    dom.byId.updateDialog.querySelector('[data-upd-key="path-manual"]').onclick();
    assert.ok(dom.byId.updateDialog.querySelector('[data-upd-key="copy-check"]'));
    assert.equal(dom.byId.updateDialog.querySelector('[data-upd-key="copy-update"]').disabled,false);
    dom.byId.updateDialog.querySelector('[data-upd-key="tab-help"]').onclick();
    assert.match(dom.byId.updateDialog.textAll(),/阵型指南/);
    ui.close();
  });
});

test('P1-B: CSS-hidden keepMounted panel invalidates clear state to unknown and resumes polling when visible again',async()=>{
  await withMockEnv(async dom=>{
    let scheduled=[];
    const realSetTimeout=globalThis.setTimeout,realClearTimeout=globalThis.clearTimeout;
    let nextId=1;
    globalThis.setTimeout=(fn,ms)=>{const id=nextId++;scheduled.push({id,fn,ms});return id};
    globalThis.clearTimeout=id=>{scheduled=scheduled.filter(x=>x.id!==id)};
    try{
      let statusCalls=0,workload='clear';
      const api=async action=>{
        if(action==='update_status'){statusCalls++;return sampleStatus(workload)}
        if(action==='update_guide')return sampleGuide();
        return {ok:true};
      };
      const ui=mountUpdate({$:dom.$,api,can:()=>true,message:()=>{},HELP:{},openTab:()=>{},isBusyModal:()=>false});
      await ui.open({focusTitle:true});
      await Promise.resolve();await Promise.resolve();
      dom.byId.updateDialog.querySelector('[data-upd-key="path-manual"]').onclick();
      assert.equal(dom.byId.updateDialog.querySelector('[data-upd-key="copy-update"]').disabled,false);
      assert.equal(statusCalls,1);

      // Hide panel via CSS (rect 0x0, NO visibilitychange!)
      dom.byId.updateBtn.rect={width:0,height:0};
      const poll1=scheduled.find(x=>x.ms===5000);
      assert.ok(poll1,'poll timer must remain scheduled');
      scheduled=scheduled.filter(x=>x!==poll1);
      await poll1.fn();
      // Must NOT hit backend while hidden, MUST invalidate clear -> unknown & lock copy-update!
      assert.equal(statusCalls,1);
      assert.equal(dom.byId.updateDialog.querySelector('[data-upd-key="copy-update"]').disabled,true);
      assert.ok(scheduled.some(x=>x.ms===5000),'poll timer must keep running to detect re-show');

      // Re-show panel while a task is now active -> next poll refreshes and keeps locked
      workload='active';
      dom.byId.updateBtn.rect={width:80,height:28};
      const poll2=scheduled.find(x=>x.ms===5000);
      scheduled=scheduled.filter(x=>x!==poll2);
      await poll2.fn();
      assert.equal(statusCalls,2);
      assert.equal(dom.byId.updateDialog.querySelector('[data-upd-key="copy-update"]').disabled,true);
      assert.match(dom.byId.updateDialog.textAll(),/检测到 1 个任务正在运行/);
      ui.close();
      assert.equal(scheduled.length,0);
    }finally{
      globalThis.setTimeout=realSetTimeout;globalThis.clearTimeout=realClearTimeout;
    }
  });
});

test('source and built MCP/Web bundles have zero [REDACTED], pass CSP/no-href guards and stay below 1 MiB',async()=>{
  const src=await readFile(resolve(root,'hosts/mcp-app/src/update.js'),'utf8');
  const mcpHtml=await readFile(resolve(root,'hosts/mcp-app/dist/console.html'),'utf8');
  const webHtml=await readFile(resolve(root,'hosts/web-console/dist/index.html'),'utf8');
  assert.ok(!src.includes('[REDACTED]'),'source must not contain [REDACTED]');
  for(const [name,html] of [['mcp',mcpHtml],['web',webHtml]]){
    assert.ok(!html.includes('[REDACTED]'),`${name} bundle must not contain [REDACTED]`);
    assert.ok(Buffer.byteLength(html)<2**20,`${name} bundle exceeded 1 MiB`);
    assert.ok(html.includes('id="updateBtn"')&&html.includes('id="updateDialog"'),`${name} missing update controls`);
    assert.ok(!/\binnerHTML\b|<[^>]+\s(?:src|href)\s*=/i.test(html),`${name} violates CSP/no-href guard`);
  }
});
