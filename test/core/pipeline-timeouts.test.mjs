import test from 'node:test';
import assert from 'node:assert/strict';
import {getEventListeners} from 'node:events';
import {setImmediate as nextTick} from 'node:timers/promises';
import {waitForTransport,PipelineTimeout} from '../../core/pipeline-timeouts.mjs';

test('transport completion detaches its own abort listener before a later manual stop',async()=>{
  const controller=new AbortController();
  const signals=[];
  for(let i=0;i<20;i++){
    assert.equal(await waitForTransport(signal=>{signals.push(signal);return i},{signal:controller.signal}),i);
  }
  const count=signals.flatMap(signal=>getEventListeners(signal,'abort')).length;
  controller.abort(Error('manual stop'));
  await nextTick();
  assert.equal(count,0);
});

test('transport timeout cancels dispatch, detaches the listener and ignores a late rejection',async()=>{
  const transport=Promise.withResolvers();
  let signal;
  const error=new PipelineTimeout('connection',{limitMs:10});
  await assert.rejects(waitForTransport(active=>{signal=active;return transport.promise},
    {deadline:Date.now()+10,timeout:()=>error}),e=>e===error);
  assert.equal(signal.reason,error);
  assert.equal(getEventListeners(signal,'abort').length,0);
  transport.reject(Error('late'));
  await nextTick();
});
