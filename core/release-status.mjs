// Shared by the service, panel and offline release report.
export const entries=Object.freeze({
  codex:'Codex 正式插件',legacy:'Codex 旧 MCP',antigravity:'Antigravity 内置面板',
  claude:'Claude Code',dsh:'DSH MCP',desktop:'DSH 桌面浮窗',drawer:'DSH 网页浮窗',web:'独立工作台'
});
export const panelRequired=id=>!['legacy','claude','dsh'].includes(id);
export const validBuild=b=>typeof b?.version==='string'&&/^\d+\.\d+\.\d+$/.test(b.version)&&
  typeof b.build==='string'&&/^[a-f0-9]{16,64}$/.test(b.build);
const same=(a,b)=>a.version===b.version&&a.build===b.build;
export function classify(disk,r={}){
  const result=(state,note)=>({state,note});
  if(r.failed||disk?.conflict)return result('失败','发布标识或关键检查异常，请检查安装路径及备份。');
  if(r.expired)return result('待核验','上次回执已过期，请回到该窗口重新检查。');
  if(r.started===false)return result('未启动','下次启动时检查此入口。');
  if(!validBuild(disk)||!validBuild(r.service)||!r.instance)return result('待核验','缺少磁盘或服务标识，请在原入口打开版本检查。');
  if(!same(disk,r.service)||r.codeChanged)return result('待重连','先保存草稿并确认所有任务结束，再单独重连经纬服务。');
  if(panelRequired(r.entry)||(r.entry==='legacy'&&(r.panel||(r.managed&&r.view)))){
    if(!validBuild(r.panel))return result('待核验','未收到当前面板版本，请在原窗口打开版本检查。');
    if(['antigravity','codex','legacy'].includes(r.entry)&&r.panelReused&&r.managed&&r.workflowReady&&!r.probe)
      return result('已生效','服务已切换，原侧栏代码与新版一致，已保留当前页面。');
    if(!same(r.service,r.panel))return result('待刷新','保存草稿后重新打开面板。刷新模型只更新目录。');
  }
  if(r.probe)return result('待核验','仅新连接通过，原窗口仍需检查。');
  if(r.entry==='unknown')return result('待核验','请核对该进程对应的宿主入口。');
  if(r.entry==='antigravity'&&r.view&&r.workflowReady===false)return result('待核验','等待当前面板加载工作流。');
  if(r.entry==='antigravity'&&r.view&&r.workflowReady===true){
    const detail=r.checked===true?'已手动选择备用型号或档位。':'无需手动选择备用档位。';
    return result('已生效','版本一致，工作流读取正常。'+detail);
  }
  if(!r.checked)return result('待核验',r.entry==='antigravity'?'在此侧栏检查协同顾问 1 的 Antigravity 备用模型和档位。':'请在此入口验证工作流读取。');
  return result('已生效',r.entry==='antigravity'?'已在该面板选择当前目录中的备用型号。':'该实例的版本一致，工作流读取成功。');
}
// Keep probes in the detail list, but never use them to judge a live window.
export function platformStatus(items,partial){
  const windows=items.filter(r=>!r.probe&&!r.expired);
  const versions=[...new Set(windows.flatMap(r=>r.expired||r.started===false?[]:[r.service?.version,r.panel?.version]).filter(Boolean))];
  const states=windows.length?windows.map(r=>r.state):['待核验'];
  const tone=states.includes('失败')?'fail':!partial&&states.every(s=>s==='已生效')?'ok':
    states.some(s=>['待刷新','待重连'].includes(s))?'warn':'untested';
  return {versions,states,tone};
}
export function rowsFor(disk,records){
  const ids=[...Object.keys(entries),...(records.some(x=>x.entry==='unknown')?['unknown']:[])];
  return ids.flatMap(entry=>{
    const data=records.filter(r=>r.entry===entry);
    return (data.length?data:[{entry}]).map(r=>({...r,label:entries[entry]??'未识别入口',...classify(disk,r)}));
  });
}
