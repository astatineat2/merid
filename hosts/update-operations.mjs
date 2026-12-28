import {realpath} from 'node:fs/promises';
import {resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {redactData} from '../core/redactor.mjs';
import {createUpdateController} from '../core/update-check.mjs';
import {buildUpdateGuide} from '../core/update-guide.mjs';

const controllers=new WeakMap();

function sharedController(rt){
  if(!controllers.has(rt)){
    const settings={repoRoot:rt.appRoot??resolve(import.meta.dirname,'..'),configDir:rt.configDir,
      adapters:rt.adapters,...rt.updateOptions};
    const controller=createUpdateController(settings);
    controllers.set(rt,{controller,repoRoot:settings.repoRoot,platform:settings.platform});
    rt.waitForUpdateIdle=()=>controller.waitForIdle();
  }
  return controllers.get(rt);
}

function invalid(){throw Object.assign(Error('无效的更新请求'),{status:400});}
function denied(){throw Object.assign(Error('当前工作台不允许此操作'),{status:403});}
function fields(body,allowed){
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!allowed.includes(key)))invalid();
}

export function registerUpdateOperations(operations,rt,options={}){
  const blocked=()=>options.receiptHost!==undefined||options.previewOnly||
    rt.receiptHost!==undefined||rt.previewOnly||rt.receiptOnly||rt.revokeReceiptWindows;
  if(blocked())return;
  const shared=()=>{if(blocked())denied();return sharedController(rt);};
  operations.set('update_status',async body=>{
    fields(body,[]);
    return shared().controller.getStatus();
  });
  operations.set('update_guide',async body=>{
    fields(body,[]);
    const {controller,repoRoot,platform}=shared();
    const status=await controller.getStatus();
    const installPath=await realpath(repoRoot).catch(()=>null);
    const guide=buildUpdateGuide({status,installPath,platform});
    if(guide.available!==true)return guide;
    const payload={...guide,installPath};
    if(!isDeepStrictEqual(redactData(payload),payload)){
      return {available:false,reason:'invalid_path',message:'安装目录路径与脱敏规则冲突，请手动打开终端进入安装目录执行 npm run update。'};
    }
    return payload;
  });
  operations.set('update_check',async body=>{
    fields(body,['mode']);
    if(!['auto','manual'].includes(body.mode))invalid();
    return shared().controller.triggerCheck({mode:body.mode});
  });
  operations.set('update_preferences',async params=>{
    fields(params,['policy']);
    const body=params.policy;
    fields(body,['operation','enabled','version']);
    const {operation,...values}=body;
    const result=await shared().controller.updatePreferences({action:operation,...values});
    if(!result.ok&&result.errorCode==='invalid_request')invalid();
    return result;
  });
}
