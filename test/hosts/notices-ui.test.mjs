import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {mountNotices} from '../../hosts/mcp-app/src/notices.js';
function fixture(){
  const requests=[],errors=[],elements=new Map();let project='A';
  const node=(tag,textContent)=>({tag,textContent,children:[],classList:{toggle(){}},
    setAttribute(k,v){this[k]=v;},append(...args){this.children.push(...args);},replaceChildren(...args){this.children=args;}});
  const $=id=>{if(!elements.has(id))elements.set(id,node(id));return elements.get(id);};
  const api=(action,params)=>{const pending=Promise.withResolvers();requests.push({project,action,params,...pending});return pending.promise;};
  const panel=mountNotices({api,$,node,button:(label,onclick)=>({...node('button',label),onclick}),
    can:()=>true,message:m=>errors.push(m),getProject:()=>project});
  const change=p=>{project=p;panel.sync(true);};
  return {panel,requests,change,errors,$};
}
const sample=id=>({unread:1,muted:false,items:[{id,kind:'budget',message:id,read:false,at:1234,count:1}]});

test('switching projects ignores late reads and prevents stale write completion from unlocking the new project',async()=>{
  const {panel,requests,change,$}=fixture();
  panel.sync();change('B');requests[1].resolve(sample('B'));await tick();
  requests[0].resolve(sample('A'));await tick();
  assert.equal($('noticeList').children[0].children[1].children[0].textContent,'B');
  $('noticeReadAll').onclick();assert.deepEqual(requests[2].params,{readIds:['B']});
  change('C');requests[3].resolve(sample('C'));await tick();
  $('noticeMute').onclick();assert.equal(requests[4].project,'C');
  requests[2].resolve(sample('B'));await tick();assert.equal($('noticeMute').disabled,true);
  requests[4].resolve({...sample('C'),muted:true});await tick();
  assert.equal($('noticeMute')['aria-pressed'],'true');
});

test('failed writes leave unread count unchanged and the update can be retried',async()=>{
  const {panel,requests,$,errors}=fixture();panel.sync();requests[0].resolve(sample('a'));await tick();
  $('noticeReadAll').onclick();requests[1].reject(Error('offline'));await tick();
  assert.equal($('noticeUnread').textContent,'1');assert.equal(errors.length,1);
  $('noticeReadAll').onclick();requests[2].resolve({items:[],muted:false,unread:0});await tick();
  assert.equal($('noticeUnread').hidden,true);
});
