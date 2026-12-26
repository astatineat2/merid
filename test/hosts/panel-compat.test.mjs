import test from 'node:test';
import assert from 'node:assert/strict';
import {compareContracts} from '../../core/installed-service.mjs';
import {consoleTools,resource} from '../../hosts/app-console.mjs';
import {handleJsonRpc} from '../../hosts/mcp-server.mjs';
import {classify} from '../../core/release-status.mjs';

const contract=()=>structuredClone([{tools:consoleTools},{resources:[resource]}]);
const panel=c=>c[0].tools.find(t=>t.name==='app_console_action');
const ops=c=>panel(c).inputSchema.properties.action.enum;
test('exact and strictly additive application commands, including the 5.7.8 to 5.7.9 shape',()=>{
 const current=contract(),old=contract(),snapshot=contract();
 assert.equal(compareContracts(current,old),'same');
 const p=panel(old).inputSchema.properties.action;
 p.enum=ops(old).filter(k=>!['quota_accounts','quota_change'].includes(k));
 assert.equal(compareContracts(old,current),'added');
 assert.equal(compareContracts(current,old),'incompatible');
 assert.deepEqual(current,snapshot);
 ops(old).reverse();
 assert.equal(compareContracts(old,current),'added');
});
test('no relaxation outside a unique app-only enum',()=>{
 for(const edit of [
   c=>ops(c).splice(0,1),c=>ops(c).push(ops(c)[0]),c=>ops(c).push(''),c=>ops(c).push({}),
   c=>panel(c).inputSchema.required.push('id'),c=>panel(c).inputSchema.additionalProperties=true,
   c=>panel(c).inputSchema.properties.action.type='integer',
   c=>panel(c).inputSchema.properties.action.default='quota_change',
   c=>panel(c).inputSchema.properties.id={type:'integer'},
   c=>panel(c)._meta.ui.visibility.push('model'),c=>c[0].tools.reverse(),
   c=>c[0].tools.push(panel(c)),c=>c[0].tools.push({name:'external'}),
   c=>c[0].tools[0].title='new title',c=>c[1].resources[0].uri='ui://other',
   c=>c[0].nextCursor='more',c=>c[1].resources.push({})]){
   const next=contract();ops(next).push('future_action');edit(next);
   assert.equal(compareContracts(contract(),next),'incompatible',String(edit));
 }
 const malformed=contract();ops(malformed).push('');assert.equal(compareContracts(malformed,contract()),'incompatible');
});
test('notify capability depends on transport and native host, old controller candidate stays compatible',async()=>{
 for(const [name,ui,enabled] of [['codex',true,true],['codex',false,false],['antigravity-client',false,true],['claude-code',false,false]]){
   for(const managed of [true,false]){
     const rt={toolListNotifications:managed,standby:true};
     const result=await handleJsonRpc(rt,{jsonrpc:'2.0',id:1,method:'initialize',params:{clientInfo:{name},capabilities:{ui}}});
     assert.deepEqual(result.result.capabilities.tools,managed&&enabled?{listChanged:true}:{});
   }
 }
});
test('real Codex panel still needs a matching or positively reused view',()=>{
 const disk={version:'5.7.10',build:'a'.repeat(64)},r={entry:'codex',service:disk,checked:true,instance:'x',managed:true,workflowReady:true,panel:{version:'5.7.9',build:'b'.repeat(64)}};
 assert.equal(classify(disk,r).state,'待刷新');
 assert.equal(classify(disk,{...r,entry:'legacy'}).state,'待刷新');
 assert.equal(classify(disk,{...r,entry:'legacy',panel:null,view:'old'}).state,'待核验');
 assert.equal(classify(disk,{...r,entry:'legacy',panel:null}).state,'已生效');
 assert.equal(classify(disk,{...r,panelReused:true}).state,'已生效');
 assert.notEqual(classify(disk,{...r,panelReused:true,probe:true}).state,'已生效');
 assert.notEqual(classify(disk,{...r,panelReused:true,workflowReady:false}).state,'已生效');
});
