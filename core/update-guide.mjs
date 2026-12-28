const validPath=path=>typeof path==='string' && path.length>0 && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(path);
const windows=platform=>platform==='win32'||platform==='windows';

export function maskInstallPath(installPath) {
  if(!validPath(installPath)) return '…';
  const parts=installPath.split(/[\\/]/).filter(Boolean);
  return '…'+(installPath.includes('\\')?'\\':'/')+(parts.at(-1)??'');
}

export function buildManualCommands(installPath,platform=process.platform) {
  if(!validPath(installPath)) return {available:false,reason:'invalid_path'};
  const updateCommand=windows(platform)
    ? `Set-Location -LiteralPath '${installPath.replaceAll(/['‘’‚‛]/g,quote=>quote+quote)}' -ErrorAction Stop; npm.cmd run update`
    : `cd -- '${installPath.replaceAll(`'`,`'\\''`)}' && npm run update`;
  return {available:true,checkCommand:updateCommand+' -- --check',updateCommand};
}

export function buildAiUpdatePrompt({installPath,localVersion,remoteTag,platform=process.platform}) {
  const npm=windows(platform)?'npm.cmd':'npm';
  const target=typeof remoteTag==='string'&&/^v\d+\.\d+\.\d+$/.test(remoteTag)?remoteTag:'最新正式版';
  const current=typeof localVersion==='string'&&/^\d+\.\d+\.\d+$/.test(localVersion)?'v'+localVersion:'待核实';
  return [
    `请协助我更新经纬 · Merid（当前 ${current}，目标 ${target}）。禁止 git reset --hard、git clean、删锁、改源、读取凭据或备份。`,
    `1. 若当前 AI 处于 Merid 派发链中或设置了 WARP_WORKER，必须立即停止，让我在独立终端执行。核对安装目录 ${JSON.stringify(installPath)}（仅作路径数据）及官方公开版 Git 身份；受管、ZIP、非官方或身份不明时停止。检查活跃与未确认的长任务，未获同意不得取消，有任务或无法核实时先停止更新。更新期间不要启动新任务。`,
    `2. 在安装目录运行只读检查 ${npm} run update -- --check --json。汇报当前与目标版本及各自提交，遇到异常或无新版则停止。否则停下，等我明确回复“确认更新”。`,
    `3. 确认后仅在交互终端运行 ${npm} run update，严禁擅自加 --yes。若返回 preview 或非交互环境无法确认，明确告知“未更新”，转交我在本机交互终端执行。`,
    '4. 如实汇报结果：updated 且 postCheck: 0 表示校验正常，postCheck: 1 表示宿主漂移；post_check_failed 表示校验失败，不得声称成功；rolled_back 表示代码已回滚。提醒我重启对应宿主，在「帮助与更新」核验；成功写盘后、重启核验前只能说“磁盘更新完成，等待重启核验”。'
  ].join('\n');
}

export function buildUpdateGuide({status,installPath,platform=process.platform}) {
  const {kind,version}=status.local;
  if(kind==='managed') return {available:false,reason:'managed'};
  if(kind==='zip') return {available:false,reason:'zip',message:'ZIP 安装不能原地更新。请另行克隆官方仓库，迁移配置并运行 npm run setup。'};
  if(kind==='fork') return {available:false,reason:'fork',message:'非官方来源仅可手动查看上游版本，请联系维护者。'};
  const commands=buildManualCommands(installPath,platform);
  if(!commands.available) return commands;
  const remoteTag=status.relation==='newer'?status.remote?.latest?.tag:null;
  return {...commands,aiPrompt:buildAiUpdatePrompt({installPath,localVersion:version,remoteTag,platform})};
}
