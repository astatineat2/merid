import test from 'node:test';
import assert from 'node:assert/strict';
import {parseProviderIds} from '../../hosts/mcp-app/src/model-diagnostics.js';
import {consoleTools} from '../../hosts/app-console.mjs';

test('供应商型号按行去重，拒绝网址、不合规字符、敏感值和超长清单',()=>{
  assert.deepEqual(parseProviderIds(' gpt-6.3-astra\r\n\ngpt-6.3-astra\nother-model'),{ids:['gpt-6.3-astra','other-model']});
  assert.deepEqual(parseProviderIds('research-tokenizer'),{ids:['research-tokenizer']});
  for(const value of ['https://example.com','sk-example1234567890','--help','too long', 'a'.repeat(81)]){
    const {error}=parseProviderIds(value);assert.ok(error);assert.ok(!error.includes(value));
  }
  assert.ok(parseProviderIds(Array.from({length:501},(_,i)=>`m-${i}`).join('\n')).error);
});

test('MCP 面板声明诊断动作、确认标志、采集时间与导入限制',()=>{
  const fields=consoleTools.find(t=>t.name==='app_console_action').inputSchema.properties;
  for(const k of ['model_diagnostics','model_provider_import','model_probe'])assert.ok(fields.action.enum.includes(k));
  assert.equal(fields.acknowledged.type,'boolean');assert.equal(fields.capturedAt.type,'integer');assert.equal(fields.modelIds.maxItems,500);
});
