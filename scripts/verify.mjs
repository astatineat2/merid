import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function runNode(args) {
  return new Promise((resolve,reject) => {
    const child = spawn(process.execPath,args,{stdio:'inherit',windowsHide:true});
    child.once('error',reject);
    child.once('close',code => resolve(code ?? 1));
  });
}

export async function runVerify({run = runNode, log = console.log} = {}) {
  const stages = [
    ['全量测试',['--test','test/**/*.test.mjs']],
    ['环境诊断',['scripts/doctor.mjs','--offline']],
    ['离线更新检查',['scripts/setup.mjs','--check']],
  ];
  const results = [];
  for (const [name,args] of stages) {
    log(`\n开始：${name}`);
    let passed = false;
    try { passed = await run(args) === 0; }
    catch (e) { log(`无法运行：${e.message}`); }
    results.push({name,passed});
  }
  for (const {name,passed} of results) log(`${name}：${passed ? '通过' : '失败'}`);
  const failures = results.filter(r => !r.passed).length;
  log(`验收汇总：通过 ${results.length - failures}/${results.length}，失败 ${failures}。`);
  return failures ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runVerify();
}
