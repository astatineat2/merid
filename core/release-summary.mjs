import {validBuild} from './release-status.mjs';

export const groups={本地:['web'],Claude:['claude'],Codex:['codex','legacy'],DSH:['dsh','desktop','drawer'],Antigravity:['antigravity']};
const priority=['失败','待重连','待刷新','待核验','已生效'];
export function summarize(data,ids){
  const active=new Map();
  const stats={count:0,tests:0,latest:[]};
  for(const id of ids){
    const h=data.history?.[id];
    if(h){stats.count+=h.count;stats.tests+=h.tests;stats.latest.push(...h.latest)}
  }
  for(const r of data.rows){
    if(!ids.includes(r.entry)||!r.instance)continue;
    if(r.probe||r.expired||r.closed){
      if(r.probe)stats.tests++;else stats.count++;
      continue;
    }
    const k=[r.entry,r.instance,r.view].join('/');
    if(!active.has(k)||r.at>=active.get(k).at)active.set(k,r);
  }
  const rows=[...active.values()].sort((a,b)=>priority.indexOf(a.state)-priority.indexOf(b.state)||b.at-a.at);
  const registration=ids.map(k=>data.registered?.rows?.[k]??'暂未确认');
  const disk=data.disk;
  const known=validBuild(disk);
  const conflict=disk?.conflict||data.registered?.rows?.web==='安装冲突';
  const broken=registration.some(x=>['登记异常','安装冲突'].includes(x));
  const installed=known&&!conflict&&!broken&&data.registered?.rows?.web==='已安装'&&
    registration.some(x=>x==='已登记'||x==='已安装');
  const mismatch=b=>validBuild(b)&&known&&(b.build!==disk.build||b.version!==disk.version);
  const verified=rows.some(r=>!r.unresponsive&&r.state==='已生效');
  const stale=rows.find(r=>!(verified&&r.unresponsive&&!r.jobs&&!r.draft)&&(r.codeChanged||mismatch(r.service)||(mismatch(r.panel)&&!(r.entry==='antigravity'&&r.panelReused&&r.managed&&r.workflowReady&&!r.probe))||
    r.state==='待重连'||r.state==='待刷新'));
  const startFailed=ids.some(id=>data.startup?.rows?.[id]==='failed'&&!rows.some(r=>r.entry===id));
  const failed=startFailed||rows.some(r=>r.failed||r.state==='失败'||r.transition==='failed');
  // A healthy headless service is usable even if the host has no panel open.
  const connected=known&&rows.some(r=>!r.unresponsive&&validBuild(r.service)&&!mismatch(r.service)&&
    (r.state==='已生效'||(!r.view&&r.checked===true)));
  const version=installed?disk.version:rows.find(r=>validBuild(r.service))?.service.version;
  let status,tone,reason;
  if(conflict||broken||failed){
    status='异常';tone='fail';
    reason=conflict?'安装文件与版本信息不一致。':broken?'插件登记异常，请检查安装。':
      startFailed?'后台启动检查失败，请查看详情。':'服务检查失败，请查看连接详情。';
  }else if(stale){
    status='待重连';tone='reconnect';
    const running=mismatch(stale.service)?stale.service:mismatch(stale.panel)?stale.panel:null;
    reason=(running&&running.version!==version?'仍有 '+running.version+' 在运行。':'当前连接与安装版本不一致。')+
      '请先保存草稿，任务结束后重连经纬。';
    if(stale.entry==='antigravity'&&stale.state==='待刷新'&&!mismatch(stale.service)&&!stale.codeChanged)
      reason='服务已更新。请先保存草稿，再关闭并重新打开经纬侧栏。';
  }else if(connected){
    status='运行中';tone='online';reason='连接正常，可以使用。';
  }else if(installed){
    const off=!rows.length&&!data.partial&&!data.registered?.timedOut;
    status=off?'未启动':'已更新';tone=off?'idle':'updated';
    reason=off?'已安装，尚未检测到运行中的连接。':'安装版本与正式版一致，连接尚未确认。';
  }else{
    // Do not infer an installation from a different platform or a timed-out scan.
    status='—';tone='idle';reason=registration.every(x=>x==='未发现登记')?'未找到插件登记。':
      registration.includes('未启用')?'插件未启用。':'未能确认安装版本，请重新检测。';
  }
  if(rows.some(r=>r.unresponsive))reason+=' 有连接未响应，唤醒后可重新检测。';
  if(installed&&registration.some(s=>!['已登记','已安装'].includes(s)))reason+=' 部分入口未确认。';
  const label=[version,status].filter(Boolean).join(' ');
  return {rows,registration,stats,version,installed,status,label,tone,reason};
}
