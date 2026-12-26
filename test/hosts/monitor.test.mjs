import test from 'node:test';
import assert from 'node:assert/strict';
import {summarize} from '../../hosts/mcp-app/src/monitor.js';
import {projectArgs} from '../../hosts/mcp-app/src/project-ui.js';
import {registerQuickReview} from '../../hosts/quick-review.mjs';

test('task counts deduplicate workers and fence project-unknown jobs',()=>{
  const {rows,queue,unknown}=summarize({runs:[{runId:'a',status:'blocked',steps:[{status:'blocked',jobId:'1',blockReason:'approval'}]}],
    jobs:[{runId:'a'},{jobId:'1'},{jobId:'2',status:'running'},{jobId:'3',projectKnown:false}]});
  assert.equal(rows.length,2);assert.equal(unknown,1);assert.equal(queue.length,1);assert.equal(queue[0].label,'待拍板');
});
test('uncertainty, stale progress, quota and failed review remain actionable',()=>{
  const {rows,queue}=summarize({runs:[
    {runId:'a',status:'running',stale:true},{runId:'b',status:'running',controller:{state:'pending'}},
    {runId:'c',status:'succeeded'},{runId:'d',status:'failed',steps:[{nodeId:'delivery:review',status:'failed'}]}],
    budget:{warnings:[{message:'用量待核对'},{message:'用量待核对'}]},pools:[{status:'exhausted'}],
    latest:{jobId:'e',status:'unknown'}});
  assert.deepEqual(rows.map(r=>r.group),['waiting','waiting','failed','done']);
  assert.deepEqual(queue.map(r=>r.label),['进度待核实','等待接管','审查未通过','独审结果待核实','预算','共享额度']);
  assert.equal(summarize({latest:{status:'passed'}}).queue.length,0);
});
test('read-only latest receipt requires a bound project',async()=>{
  const routes={};registerQuickReview({config:{projectBindings:[]}},(name,fields,f)=>routes[name]=f);
  assert.deepEqual(projectArgs('quick_review_latest',{},'repo'),{repoPath:'repo'});
  await assert.rejects(()=>routes.quick_review_latest({repoPath:process.cwd()}));
  await assert.rejects(()=>routes.quick_review_status({repoPath:process.cwd(),jobId:'test'}),/绑定/);
});
