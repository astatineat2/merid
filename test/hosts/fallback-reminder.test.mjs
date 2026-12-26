import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {normalizeWorkflow} from '../../core/workflow-engine.mjs';
import {
  STORAGE_KEYS,
  FALLBACK_GUIDE,
  missingFallbackLanes,
  shouldPromptFallback,
  createFallbackReminder,
} from '../../hosts/mcp-app/src/fallback-reminder.js';

function memoryStorage(initial={}){
  const map=new Map(Object.entries(initial));
  return {
    getItem:k=>map.has(k)?map.get(k):null,
    setItem:(k,v)=>{map.set(k,String(v))},
    removeItem:k=>{map.delete(k)},
  };
}

function makeFakeDom(){
  function createEl(tag,text){
    const attrs=new Map();
    const el={
      tagName:tag.toUpperCase(),
      id:'',
      className:'',
      type:'',
      open:false,
      textContent:text===undefined?'':String(text),
      children:[],
      onclick:null,
      oncancel:null,
      setAttribute(k,v){attrs.set(k,String(v));if(k==='open')this.open=true},
      getAttribute(k){return attrs.get(k)??null},
      append(...nodes){this.children.push(...nodes)},
      replaceChildren(...nodes){this.children=[...nodes]},
      showModal(){this.open=true},
      close(){this.open=false},
      focus(){},
      querySelector(sel){
        if(sel==='.primary')return findByClass(this,'primary');
        return null;
      },
    };
    return el;
  }
  function findByClass(root,cls){
    for(const c of root.children??[]){
      if(!c||typeof c!=='object')continue;
      if(String(c.className??'').split(/\s+/).includes(cls))return c;
      const hit=findByClass(c,cls);
      if(hit)return hit;
    }
    return null;
  }
  function findButton(root,label){
    for(const c of root.children??[]){
      if(!c||typeof c!=='object')continue;
      if(c.tagName==='BUTTON'&&c.textContent===label)return c;
      const hit=findButton(c,label);
      if(hit)return hit;
    }
    return null;
  }
  const body=createEl('body');
  const document={
    body,
    createTextNode:text=>({textContent:String(text)}),
    querySelector(sel){
      if(sel==='dialog[open]')return body.children.find(c=>c.tagName==='DIALOG'&&c.open)??null;
      return null;
    },
  };
  const node=(tag,text)=>createEl(tag,text);
  const button=(text,fn)=>{const b=createEl('button',text);b.onclick=fn;return b};
  return {document,node,button,findButton};
}

test('missingFallbackLanes checks only active non-host lanes without fallbacks',()=>{
  const daily=normalizeWorkflow({activePreset:'daily'});
  assert.deepEqual(missingFallbackLanes(daily).map(x=>x.key),['builder','review']);

  const withFallbacks=normalizeWorkflow({
    activePreset:'daily',
    lanes:{builder:{fallbacks:[{agent:'codex',model:'gpt-6.2-sol',effort:'',costGuard:'ask'}]}},
    delivery:{review:{fallbacks:[{agent:'claude',model:'claude-sonnet',effort:'',costGuard:'ask'}]}},
  });
  assert.deepEqual(missingFallbackLanes(withFallbacks),[]);

  const supervised=normalizeWorkflow({
    activePreset:'supervised_full',
    extraAdvisorMode:'audit',
    stepsEnabled:{multiPropose:true,design:false,build:true},
    deliveryEnabled:{review:false},
  });
  assert.deepEqual(missingFallbackLanes(supervised).map(x=>x.key),['advisor1','advisor2','builder']);
});

test('advisor2 follows the active engine step for each mode',()=>{
  for(const extraAdvisorMode of ['off','audit','parallel'])for(const multiPropose of [false,true])for(const auditPlan of [false,true]){
    const lanes={advisor2:{agent:'codex'}};
    const missing=missingFallbackLanes({lanes,extraAdvisorMode,stepsEnabled:{multiPropose,auditPlan}});
    assert.equal(missing.some(item=>item.key==='advisor2'),extraAdvisorMode==='audit'?auditPlan:extraAdvisorMode==='parallel'&&multiPropose);
  }
});

test('switching to design repaints the editor and focuses add before the collapse trigger',async()=>{
  const source=await readFile(new URL('../../hosts/mcp-app/src/workflow.js',import.meta.url),'utf8');
  const focus=source.slice(source.indexOf('function focusFallbackLane'),source.indexOf('const fallbackReminder='));
  assert.match(focus,/designOverride=true;[\s\S]*?(?:render|paintEditor)\(\)/);
  assert.match(focus,/querySelector\?\.\('\.fallback-add'\)\s*\?\?\s*host\?\.querySelector\?\.\('\.fallback-trigger'\)/);
});

test('shouldPromptFallback enforces missing-lane gate, first-use once, per-reason dismiss, and permanent mute',()=>{
  const wfMissing=normalizeWorkflow({activePreset:'daily'});
  const wfFull=normalizeWorkflow({
    activePreset:'daily',
    lanes:{builder:{fallbacks:[{agent:'codex',model:'gpt-6.2-sol',effort:'',costGuard:'ask'}]}},
    delivery:{review:{fallbacks:[{agent:'claude',model:'claude-sonnet',effort:'',costGuard:'ask'}]}},
  });

  assert.equal(shouldPromptFallback({workflow:wfFull,reason:'first_use'}),false);
  assert.equal(shouldPromptFallback({workflow:wfFull,reason:'workflow_saved'}),false);
  assert.equal(shouldPromptFallback({workflow:wfFull,reason:'long_run'}),false);

  assert.equal(shouldPromptFallback({workflow:wfMissing,reason:'first_use'}),true);
  assert.equal(shouldPromptFallback({workflow:wfMissing,reason:'first_use',firstUseSeen:true}),false);
  assert.equal(shouldPromptFallback({workflow:wfMissing,reason:'workflow_saved',firstUseSeen:true}),true);
  assert.equal(shouldPromptFallback({workflow:wfMissing,reason:'workflow_saved',dismissedReasons:new Set(['workflow_saved'])}),false);
  assert.equal(shouldPromptFallback({workflow:wfMissing,reason:'long_run',dismissedReasons:new Set(['workflow_saved'])}),true);
  assert.equal(shouldPromptFallback({workflow:wfMissing,reason:'long_run',muted:true}),false);
  assert.equal(shouldPromptFallback({workflow:wfMissing,reason:'unknown'}),false);
});

test('fallback reminder modal supports 去配置 / 暂不配置 / 不再提醒 and manual restore without innerHTML',async()=>{
  const src=await readFile(new URL('../../hosts/mcp-app/src/fallback-reminder.js',import.meta.url),'utf8');
  assert.doesNotMatch(src,/innerHTML|outerHTML|insertAdjacentHTML/);
  assert.ok(FALLBACK_GUIDE.length>=4);

  const prevDoc=globalThis.document;
  const dom=makeFakeDom();
  globalThis.document=dom.document;
  try{
    const wf=normalizeWorkflow({activePreset:'daily'});
    const store=memoryStorage();
    const focused=[],toasts=[];
    let mutedState=false,continued=0;
    const reminder=createFallbackReminder({
      node:dom.node,
      button:dom.button,
      message:t=>toasts.push(t),
      getWorkflow:()=>wf,
      focusLane:lane=>focused.push(lane),
      onMuteChange:v=>{mutedState=v},
      storage:store,
    });

    // 1. first_use -> 去配置
    assert.equal(reminder.maybePrompt('first_use'),true);
    const dlg=dom.document.body.children[0];
    assert.equal(dlg.open,true);
    dom.findButton(dlg,'去配置').onclick();
    assert.equal(dlg.open,false);
    assert.deepEqual(focused,['builder']);
    assert.equal(store.getItem(STORAGE_KEYS.firstUseSeen),'1');
    assert.equal(reminder.maybePrompt('first_use'),false);

    // 2. workflow_saved -> 暂不配置
    assert.equal(reminder.maybePrompt('workflow_saved'),true);
    dom.findButton(dlg,'暂不配置').onclick();
    assert.equal(reminder.maybePrompt('workflow_saved'),false);

    // 3. long_run -> 不再提醒 (continues launch callback & persists mute)
    assert.equal(reminder.maybePrompt('long_run',{onContinue:()=>{continued++}}),true);
    dom.findButton(dlg,'不再提醒').onclick();
    assert.equal(continued,1);
    assert.equal(mutedState,true);
    assert.equal(store.getItem(STORAGE_KEYS.muted),'1');
    assert.equal(reminder.maybePrompt('long_run'),false);
    assert.ok(toasts.some(t=>t.includes('已关闭备用模型自动提醒')));

    // 4. manual openGuide -> 恢复自动提醒
    assert.equal(reminder.openGuide(),true);
    dom.findButton(dlg,'恢复自动提醒').onclick();
    assert.equal(mutedState,false);
    assert.equal(store.getItem(STORAGE_KEYS.muted),null);
    assert.equal(reminder.maybePrompt('long_run'),true);
  }finally{
    globalThis.document=prevDoc;
  }
});
