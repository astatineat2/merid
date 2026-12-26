import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {open} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {enqueueManaged,readManager,runManager} from '../core/pipeline-manager.mjs';
import {localConfig,resolveConfigDir,stateHome} from '../adapters/adapter-contract.mjs';

const pipeline=resolve(import.meta.dirname,'pipeline.mjs');
async function spawnDetached(command,log,configDir){
  const out=await open(log,'a',0o600);
  try{
    const child=spawn(process.execPath,[pipeline,...command],{windowsHide:true,detached:true,
      stdio:['ignore',out.fd,out.fd],env:{...process.env,WARP_CONFIG_DIR:configDir}});
    await once(child,'spawn');child.unref();
    return {pid:child.pid};
  }finally{await out.close();}
}
export async function managerFor(cli,dir){
  const configDir=resolveConfigDir({configDir:dir});
  const config=await localConfig(join(configDir,'config.json')),home=stateHome(config);
  const idleMs=config.pipelineManager?.idleMs??900000;
  if(!Number.isSafeInteger(idleMs)||idleMs<100||idleMs>86400000)throw Error('后台空闲时间需为 100 到 86400000 毫秒');
  const inspect=id=>cli.status(id);
  const launch=async id=>{
    const row=await inspect(id);
    if(row.status!=='queued'||row.managedConfig!==configDir)throw Error('运行已停止或与管理者配置目录不匹配');
    return spawnDetached(['worker',id],row.logPath,configDir);
  };
  return {
    configDir,
    read:()=>readManager(home),
    run:()=>runManager(home,{inspect,launch,idleMs}),
    async submit(row,print){
      await enqueueManaged(home,row.id);
      await spawnDetached(['manager'],join(home,'pipeline-manager.log'),configDir);
      const deadline=Date.now()+5000;
      do{
        const current=await inspect(row.id);
        if(current.status==='blocked'){print('管理任务已阻塞：'+current.reason);return 1;}
        if(current.status==='running'||current.status==='succeeded'){
          print('管理者已核对执行进程。日志 '+row.logPath);return 0;
        }
        await delay(100);
      }while(Date.now()<deadline);
      print('已登记，尚未确认执行，使用 manager-status 和 status 核对，勿重复发送。');
      return 1;
    }
  };
}
