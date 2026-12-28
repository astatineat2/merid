import {createInterface} from 'node:readline/promises';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import {runUpdate} from '../core/updater.mjs';

function describe(plan) {
  return [`当前：v${plan.currentVersion} ${plan.head ?? 'ZIP'}`,`目标：${plan.tag} ${plan.commit}`,
    `发行说明：${plan.releaseUrl}`,`配置备份目录：${plan.backupDir}`,
    '更新前请先停止所有经纬长任务，更新期间不要启动新任务；完成后请重启对应宿主。',
    '更新后将启动全新 Node.js 进程运行 scripts/setup.mjs --check --json 校验，不自动安装宿主。'].join('\n');
}

export async function updateCli(argv,{input=process.stdin,output=process.stdout,diagnostics=process.stderr,...context}={}) {
  let reader, lines, shown=false;
  const json = argv.includes('--json');
  const prompts = json ? diagnostics : output;
  const ask = async prompt=>{
    reader ??= createInterface({input,output:prompts,terminal:typeof input.setRawMode==='function'});
    lines ??= reader[Symbol.asyncIterator]();
    prompts.write(prompt+' [y/N] ');
    return /^(?:y|yes|是)$/i.test((await lines.next()).value?.trim() ?? '');
  };
  try {
    const {values} = parseArgs({args:argv,options:{check:{type:'boolean'},yes:{type:'boolean'},json:{type:'boolean'}}});
    const interactive = input.isTTY && output.isTTY;
    const result = await runUpdate({...context,...values,
      confirm:interactive ? plan=>{
        shown=true;
        prompts.write(describe(plan)+'\n');
        return ask('确认更新？');
      } : undefined,
      confirmRollback:interactive ? ()=>ask('更新后校验失败，是否回滚代码并保留用户配置？') : undefined});
    if (json) output.write(JSON.stringify(result)+'\n');
    else {
      if (result.plan && !shown) output.write(describe(result.plan)+'\n');
      output.write(result.message+'\n');
    }
    return result.exitCode;
  } catch {
    const message = '用法：npm run update -- [--check] [--yes] [--json]';
    output.write((json ? JSON.stringify({status:'failed',exitCode:1,message}) : message)+'\n');
    return 1;
  } finally { reader?.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await updateCli(process.argv.slice(2));
}
