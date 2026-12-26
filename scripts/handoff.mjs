import {readFile} from 'node:fs/promises';
import {localConfig,stateHome} from '../adapters/adapter-contract.mjs';
import {registerDelivery,controlDelivery,deliveryAction,syncDelivery} from '../hosts/handoff-delivery.mjs';

async function main([command,argument,revision,...rest]){
  const home=stateHome(await localConfig());
  if(command==='unlink'&&argument&&revision&&!rest.length)return controlDelivery(home,argument,command,revision);
  if(argument&&!rest.length&&(!revision||command==='advance')){
    if(['stop','advance','revoke'].includes(command))return controlDelivery(home,argument,command,Number(revision));
    if(['bind','export','receive','sync'].includes(command)){
      const data=JSON.parse((await readFile(argument,'utf8')).replace(/^\uFEFF/,''));
      if(command==='sync'){
        try{
          const result=await syncDelivery(home,data);
          if(!result.complete)process.exitCode=2;
          return result;
        }catch{throw Error('联动失败，请核对登记、停用状态、归属、证据和有效期')}
      }
      if(command==='bind')return registerDelivery(home,data);
      return deliveryAction(home,{...data,action:'handoff_'+command});
    }
  }
  throw Error('用法: handoff.mjs bind|export|receive|sync <json文件> 或 unlink <运行号> goal|session 或 stop|revoke <运行号> 或 advance <运行号> <新目标版本>');
}
main(process.argv.slice(2)).then(result=>console.log(JSON.stringify(result))).catch(e=>{
  console.error(e.code&&e.code!=='INVALID_HANDOFF'&&!e.code.startsWith('HANDOFF_')?'交接失败，请检查本地记录与文件':e.message);
  process.exitCode=1;
});
