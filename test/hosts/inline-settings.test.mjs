import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

for (const bundle of ['mcp-app/dist/console.html','web-console/dist/index.html']) {
  test(`${bundle} 常用阵型设置在主界面，只有Antigravity策略默认收起`,async()=>{
    const html=await readFile(new URL(`../../hosts/${bundle}`,import.meta.url),'utf8');
    const panel=html.match(/<article\b[^>]*\bid="settingsPanel"[^>]*>[\s\S]*?<\/article>/)?.[0];
    assert.ok(panel,'主界面缺少设置区');
    assert.ok(html.indexOf(panel)<html.indexOf('id="lanes"'));
    assert.doesNotMatch(panel.split('>')[0],/\bhidden\b/);
    assert.doesNotMatch(html,/\b(?:settingsDrawer|saveFlowDrawer|openSettings|closeSettings|drawerScope)\b/);
    const box=panel.match(/<details\b[^>]*>[\s\S]*?<\/details>/)?.[0];
    assert.ok(box,'应提供可展开的Antigravity设置');
    assert.doesNotMatch(box.split('>')[0],/\bopen\b/);
    assert.match(box,/<summary[^>]*>[^<]*Antigravity/);
    assert.match(box,/id="longRunPolicy"/);
    for(const id of ['presets','policy','failoverPolicy','inheritSettings']){
      assert.ok(panel.replace(box,'').includes(`id="${id}"`),`${id} 应放在折叠区外`);
    }
  });
}
