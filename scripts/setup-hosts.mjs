import { pathToFileURL } from 'node:url';
import { applyHostSetup, expandHosts, inspectHostRegistrations, inspectInstallation, planHostSetup, registerInstallation } from '../core/host-installer.mjs';

export function parseArgs(argv) {
  const hosts = [], options = {apply:false,uninstall:false,force:false,status:false,json:false};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--host' && argv[i+1]) hosts.push(argv[++i]);
    else if (arg.startsWith('--') && Object.hasOwn(options,arg.slice(2))) options[arg.slice(2)] = true;
    else throw Error(`未知参数或缺少参数值：${arg}`);
  }
  return {...options,hosts:expandHosts(hosts.length ? hosts : 'all')};
}
export async function setupHosts(argv, context = {}) {
  const {apply,hosts,force,uninstall,status,json} = parseArgs(argv);
  if (status) {
    const reports = await inspectHostRegistrations(context);
    if (json) return JSON.stringify(reports,null,2);
    const flag = x => x === null ? '—' : x ? '是' : '否';
    return ['宿主\t可用\t插件\tMCP\tSkill\tHook\t路径漂移', ...Object.entries(reports).map(([host,r]) =>
      [host,...[r.available,r.pluginInstalled,r.mcpRegistered,r.skillInstalled,r.hookRegistered,r.drifted].map(flag),r.error].filter(Boolean).join('\t'))].join('\n');
  }
  const plan = await planHostSetup({...context,hosts,force,uninstall});
  if (apply && !uninstall) {
    const reports = await inspectHostRegistrations({...context,inspectRoots:true});
    const {appRoot,differences} = await inspectInstallation(context,reports);
    const conflict = differences.find(item=>item.protectedRoot);
    if (conflict) throw Error(`受管或独立安装保护：${conflict.root} → ${appRoot}；请用 npm run setup 交互核对迁移。`);
  }
  await applyHostSetup(plan,{dryRun:!apply,runCli:context.runCli});
  if (apply) await registerInstallation(context,{uninstall});
  // nextContent may contain unrelated secrets in host config; never print it.
  const summary = plan.map(({nextContent,env,...step}) => step);
  if (json) return JSON.stringify({dryRun:!apply,plan:summary},null,2);
  return [apply ? '已执行可自动处理的变更；manual 项需手动处理，blocked 项已跳过。' : '当前为预览模式，加 --apply 才会真正执行。',
    ...summary.map(s => `[${s.status}] ${s.host}/${s.component}：${s.detail}\n  ${s.target}`)].join('\n');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(await setupHosts(process.argv.slice(2))); }
  catch (e) { console.error(process.argv.includes('--json') ? JSON.stringify({error:e.message}) : e.message); process.exitCode = 1; }
}
