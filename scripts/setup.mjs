import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { capture, localConfig, resolveConfigDir } from '../adapters/adapter-contract.mjs';
import { applyHostSetup, expandHosts, inspectHostRegistrations, inspectInstallation, planHostSetup, registerInstallation } from '../core/host-installer.mjs';
import { doctor, doctorRequirementsMet } from './doctor.mjs';
import { planStatePurge } from './setup-purge.mjs';

const hostChoices = 'claude、codex、dsh、antigravity、dsh-float';
const flags = new Set(['--check','--uninstall','--purge-state','--yes','--json']);
const actions = new Set(['create','update','remove']);
const statusNames = {create:'新增',update:'更新',remove:'移除',skip:'跳过',manual:'需手动处理',conflict:'冲突',blocked:'已跳过（受限）'};
const componentNames = {plugin:'插件',mcp:'mcp',pluginMcp:'插件 MCP',pluginSkill:'插件 Skill',skill:'Skill',hook:'钩子',command:'命令 /warp',meridCommand:'命令 /merid',desktop:'desktop',web:'web'};
const confirmed = answer => /^(?:是|y|yes)$/i.test(answer ?? '');

function parse(argv) {
  const selected = [], seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--host' && argv[i+1] && !argv[i+1].startsWith('--')) selected.push(argv[++i]);
    else if (flags.has(a)) seen.add(a);
    else throw Error(`未知参数或缺少参数值：${a}。遇到冲突，请另用 setup:hosts 预览并决定是否使用 --force。`);
  }
  const [check,uninstall,purge,yes,json] = [...flags].map(flag => seen.has(flag));
  if (check && (uninstall || purge || yes || selected.length)) throw Error('--check 只能与 --json 同时使用。');
  if (json && !check) throw Error('--json 仅用于 --check。');
  if (purge && !uninstall) throw Error('--purge-state 必须与 --uninstall 一起使用。');
  if (uninstall && selected.length) throw Error('--uninstall 自动选择检测到的宿主，不接受 --host。');
  if (yes && !uninstall && !selected.length) throw Error('安装时 --yes 必须与 --host 一起使用。');
  return {check,uninstall,purge,yes,json,hosts:selected.length ? expandHosts(selected) : null};
}

function showStatus(reports, log) {
  const mark = v => v == null ? '—' : v ? '是' : '否';
  log('宿主当前状态（仅本地文件和命令路径）：');
  log('宿主\t可用\t插件\tMCP\tSkill\t钩子\t路径漂移');
  for (const [host,r] of Object.entries(reports)) {
    log([host,...[r.available,r.pluginBundlePrepared ?? r.pluginInstalled,r.mcpRegistered,r.skillInstalled,r.hookRegistered,r.drifted].map(mark),r.error ?? r.pluginError].filter(v => v != null).join('\t'));
  }
}

async function checkRegistrations(reports, context, log) {
  const driftHosts = [], errors = [];
  const path = resolve(resolveConfigDir({root:context.repoRoot,configDir:context.configDir}),'config.json');
  let configError = null;
  try { await localConfig(path); }
  catch {
    configError = `配置无法读取或 JSON 无效：${path}`;
    errors.push(configError);
    log(configError);
  }
  for (const [host,r] of Object.entries(reports)) {
    if (r.drifted) log(`${host}：路径漂移或注册不完整（${r.driftReasons.join('、')}）。请先预览 npm run setup -- --host ${host}，再重启 ${host} 的 MCP 或宿主。`);
    if (r.error || r.pluginError) {
      errors.push(`${host}：${r.error || r.pluginError}`);
      log(`${host}：无法完整检查。请检查上方配置错误，再运行 --check。`);
      continue;
    }
    const missing = [!r.mcpRegistered&&'MCP 注册',r.skillInstalled===false&&'Skill',r.hookRegistered===false&&'Hook',r.commandInstalled===false&&'Claude 命令',host==='antigravity'&&!r.pluginInstalled&&'插件'].filter(Boolean);
    const incomplete = host !== 'dsh-float' && r.present && missing.length > 0;
    if (incomplete) log(`${host}：安装不完整（缺少 ${missing.join('、')}）。请预览 npm run setup -- --host ${host} 后重新安装，再重启 ${host}。`);
    if (r.optionalMeridUpgrade) log('claude：可选升级，重新安装可添加 /merid；原有 /warp 仍可使用。');
    if (!r.drifted) log(`${host}：${r.present ? '未发现路径漂移' : '未检测到注册，无需更新' }。`);
    const {checked,changed} = r.content;
    if (changed.length) log(`${host}：内容不一致（${changed.map(c => componentNames[c]).join('、')}）。请预览重新安装，处理冲突后重启 ${host}。`);
    else if (checked.length) log(`${host}：已比较的${checked.map(key=>componentNames[key]).join('、')}内容一致。`);
    else if (r.present) log(`${host}：没有可比较的 Skill／插件副本。`);
    const brokenFloat = host === 'dsh-float' && r.present && !r.pluginInstalled;
    if (brokenFloat && !r.drifted) log(`${host}：依赖记录或本地链接不完整，请在关闭 DSH 后预览重新安装。`);
    for (const [key,path] of Object.entries(r.targetPaths)) {
      if (r.present || r.drifted || brokenFloat || changed.includes(key)) log(`  ${componentNames[key]}：${path}`);
    }
    if (r.drifted || incomplete || changed.length || brokenFloat) driftHosts.push(host);
  }
  log('此命令无法读取运行中 MCP 的版本。请在各宿主用 open_console 打开工作台，查看版本漂移横幅（runtime_version_status）；如提示漂移，重启该宿主的 MCP 后重新检查。');
  const exitCode = errors.length ? 2 : driftHosts.length ? 1 : 0;
  return {status:['clean','drift','error'][exitCode],exitCode,configValid:!configError,configError,driftHosts,errors,reports};
}

function hookHint(log) {
  log('commit-msg 钩子不由向导修改。请在绑定仓库运行 git config --show-origin --path --get core.hooksPath；未设置时运行 git rev-parse --git-path hooks。');
  log('仅在确认目录属于该仓库（或其 Git 公共目录）、不是联接或跨仓库共享目录后，预览 commit-msg 和 commit-msg.pre-warp。确认 commit-msg 是 Merid 生成且未被改写的包装脚本后，有原钩子备份则恢复备份，否则只移除该包装脚本；不修改全局 core.hooksPath。');
}

export async function runSetup(argv, {input = process.stdin, output = process.stdout, runCli = capture, ...context} = {}) {
  const log = line => output.write(`${line}\n`);
  const tty = input.isTTY === true && output.isTTY === true;
  let reader, lines;
  const ask = async prompt => {
    reader ??= createInterface({input,output,terminal:Boolean(input.isTTY && typeof input.setRawMode === 'function')});
    lines ??= reader[Symbol.asyncIterator]();
    log(prompt);
    const {value} = await lines.next();
    return value?.trim();
  };
  try {
    const opts = parse(argv);
    const diagnosis = opts.check || opts.uninstall ? null : await doctor({...context,offline:true,smoke:false,includeHosts:false});
    if (diagnosis) {
      log(`环境诊断：Node.js 24 ${diagnosis.node.supported ? '满足' : '不满足'}（${diagnosis.node.version}）；Git ${diagnosis.git.available ? '满足' : '不满足'}。`);
    }
    const reports = await inspectHostRegistrations({...context,compareContent:opts.check,inspectRoots:!opts.check&&!opts.uninstall});
    if (!opts.json) showStatus(reports,log);
    if (opts.check) {
      const result = await checkRegistrations(reports,context,opts.json ? ()=>{} : log);
      if (opts.json) log(JSON.stringify(result));
      return result.exitCode;
    }

    let hosts = opts.hosts;
    let uncertain = false;
    if (opts.uninstall) {
      hookHint(log);
      hosts = Object.keys(reports).filter(host => reports[host].present);
      uncertain = Object.values(reports).some(r => r.error || r.pluginError);
      if (uncertain) log('有宿主无法完整检查，可能存在未列出的注册；请先处理上方错误。');
    } else if (!hosts) {
      const detected = expandHosts().filter(host=>reports[host].available===true);
      const hint = detected.length ? `已检出，回车选 ${detected.join('、')}` : '未检出默认宿主，请手动指定，回车退出';
      const answer = tty ? await ask(`请选择宿主（用逗号分隔：${hostChoices}；${hint}）：`) : 'all';
      if (answer === undefined) { log('输入已结束，未执行。'); return 0; }
      if (!answer && !detected.length) { log('没有已检出的可用宿主，未执行。'); return 0; }
      hosts = answer ? expandHosts(answer.split(/[,，]/).map(s => s.trim())) : detected;
    }
    if (!opts.uninstall) {
      const choices = [];
      if ((reports.dsh.mcpRegistered || hosts.includes('dsh')) && !reports['dsh-float'].pluginInstalled && !hosts.includes('dsh-float')) {
        choices.push(['dsh-float','是否安装 DSH 浮窗抽屉（dsh-float，安装前请关闭 DSH；未初始化的 profile 不会自动创建）？[y/N]']);
      }
      if (reports.antigravity.available && !reports.antigravity.pluginInstalled && !hosts.includes('antigravity')) {
        choices.push(['antigravity','是否安装 Antigravity 原生侧边栏（antigravity）？[y/N]']);
      }
      if (choices.length) log('原生界面可选，不安装也可运行 npm run console 使用独立 Web 工作台。');
      if (tty && !opts.hosts && !opts.yes) for (const [host,prompt] of choices) {
        const answer = await ask(prompt);
        if (answer === undefined) { log('输入已结束，未执行。'); return 0; }
        if (confirmed(answer)) hosts.push(host);
      }
    }
    const {appRoot,differences} = opts.uninstall ? {differences:[]} : await inspectInstallation(context,reports);
    const protectedRoot = differences.some(item=>item.protectedRoot);
    for (const item of differences) {
      log(`${item.host}：旧路径 ${item.root} → 新路径 ${appRoot}`);
      if (item.protectedRoot) log('受管运行区或有效独立安装保护：不会覆盖原运行区；迁移将改写所选宿主注册和本地安装登记。');
      else if (item.missing) log('检测到失效旧路径，可执行统一迁移（写入前保留 .warp-bak-* 备份）。');
      else log('旧目录仍存在，无法确认安装归属；请人工核对。');
    }
    const migrations = differences.filter(item=>item.protectedRoot||item.missing);
    const plan = hosts.length ? await planHostSetup({...context,hosts,uninstall:opts.uninstall,force:false,migrations}) : [];
    log(opts.uninstall ? '卸载计划预览：' : '安装计划预览：');
    if (!hosts.length) log('未检测到可列入计划的宿主注册。');
    for (const s of plan) log(`[${statusNames[s.status]}] ${s.host}/${s.component}：${s.detail}\n  ${s.target}`);
    const conflicts = plan.some(s => s.status === 'conflict');
    if (plan.some(s => s.status === 'conflict' && s.component !== 'command')) log('向导不会自动使用 --force。请用 npm run setup:hosts -- --host <宿主> 单独预览，核对后再决定是否加 --force（卸载还须加 --uninstall，执行须加 --apply）。');
    const purge = opts.purge ? await planStatePurge(context) : null;
    if (purge) {
      log('本地数据清理预览（保留模板、工作树、未知文件和目录）：');
      for (const {path,size} of purge.files) log(`  ${path}（${size} 字节）`);
      for (const note of purge.notices) log(note);
      if (!purge.files.length) log('没有可安全清理的文件。');
    }
    if (!tty && !opts.yes) {
      log('非交互预览模式，未写入。安装须显式指定 --host 并传 --yes；卸载使用 --uninstall --yes。');
      if (purge) log('非交互模式不清理本地数据。');
      return uncertain ? 1 : 0;
    }
    if (protectedRoot && (!tty || await ask('确认切换安装登记？请输入「迁移」继续，其他输入取消：') !== '迁移')) {
      log('未明确确认迁移，已中止；请在交互终端核对两个安装目录。');
      return 1;
    }
    if ((diagnosis && !doctorRequirementsMet(diagnosis)) || conflicts) {
      log('必需项不足或计划存在冲突，未执行。');
      return 1;
    }
    if (!opts.yes && !confirmed(await ask('确认执行以上宿主计划？[是/否，默认否]'))) {
      log('未确认，不执行任何写入。');
      return 0;
    }

    await applyHostSetup(plan,{dryRun:false,runCli:(bin,args,options) => runCli(bin,args,{...options,env:{...options.env,
      DO_NOT_TRACK:'1',DISABLE_TELEMETRY:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
      COREPACK_ENABLE_NETWORK:'0',npm_config_offline:'true',npm_config_ignore_scripts:'true',npm_config_update_notifier:'false'}})});
    let purged = false;
    const changed = [...new Set(plan.filter(s => actions.has(s.status)).map(s => s.host === 'dsh-float' ? 'dsh' : s.host))];
    const manual = plan.some(s => s.status === 'manual');
    if (changed.length) log(`下一步：请重启这些宿主的 MCP 或宿主：${changed.join('、')}。`);
    if (manual) log('仍有需手动处理的项目；请按预览说明核对。');
    if (!opts.uninstall) {
      const installed = await inspectHostRegistrations(context);
      const tips = {claude:'Claude Code：/merid（兼容 /warp）或调用 open_console',codex:'Codex：调用 open_console',dsh:'DSH：调用 open_console',antigravity:'Antigravity：侧边栏打开经纬或调用 open_console','dsh-float':'DSH 浮窗：重启 DSH 后打开经纬抽屉'};
      for (const host of hosts) {
        const report = installed[host];
        if (!report.drifted && !report.disabled && (report.mcpRegistered || report.pluginInstalled)) log(tips[host]);
      }
      log('通用启动：npm run console');
      log('卸载预览：npm run setup -- --uninstall（查看计划后回车取消）');
    }
    if (purge) {
      if (!tty) log('非交互模式不清理本地数据，--yes 不能代替二次确认。');
      else if (uncertain || manual) log('宿主卸载尚未核实完整，保留本地数据。');
      else if (purge.files.length) {
        if (await ask('二次确认：请先退出 Merid 的 MCP 和后台任务。确需永久删除以上本地文件，请输入「清理」：') === '清理') {
          await purge.apply();
          purged = true;
          log('已清理预览中的本地文件。');
        } else log('未进行本地数据清理。');
      }
    }
    if (!purged) await registerInstallation(context,opts);
    // 卸载仍有需手动处理的注册时未完成，返回非零让自动化识别
    return uncertain || (opts.uninstall && manual) ? 1 : 0;
  } catch (e) {
    if (argv.includes('--check')) {
      const message = `检查未能完成：${e.message}`;
      log(argv.includes('--json') ? JSON.stringify({status:'error',exitCode:2,configValid:false,configError:null,driftHosts:[],errors:[message],reports:{}}) : message);
      return 2;
    }
    log(`操作未能完成：${e.message}`);
    return 1;
  } finally { reader?.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runSetup(process.argv.slice(2));
}
