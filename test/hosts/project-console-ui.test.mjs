import test from 'node:test';
import assert from 'node:assert/strict';
import * as projectUi from '../../hosts/mcp-app/src/project-ui.js';
import {projectArgs,restoreProject,rememberProject,consoleShortcut,projectSettingsPatch} from '../../hosts/mcp-app/src/project-ui.js';

const repoPath='D:\\项目 甲';

test('只有支持项目的请求才带项目路径，全局保留原有参数',()=>{
  for(const action of ['state','update_workflow','workflow_dry_run','workflow_run_poll','workflow_run_list','workflow_run_get','workflow_notices','workflow_notice_update','active_jobs_poll','failover_status','failover_decide','failover_restore_primary','git_hook_status','install_git_hook','route_check','history_query','handoff_publish','handoff_claim','handoff_complete']){
    assert.deepEqual(projectArgs(action,{limit:2},repoPath),{limit:2,repoPath});
    assert.deepEqual(projectArgs(action,{limit:2},''),{limit:2});
  }
  assert.deepEqual(projectArgs('install_git_hook',{repoPath:'原有工作树'},repoPath),{repoPath:'原有工作树'});
  assert.deepEqual(projectArgs('handoff_claim',{repoPath:''},repoPath),{repoPath:''});
  assert.deepEqual(projectArgs('install_git_hook',{repoPath:'原有工作树'},''),{repoPath:'原有工作树'});
  for(const action of ['project_list','model_catalog','usage_query','read_diff','cancel_job']){
    assert.deepEqual(projectArgs(action,{},repoPath),{});
  }
});

test('恢复存储中的有效项目，失效项目回归全局，禁用存储不妨碍使用',()=>{
  const projects=[{repoPath}];
  const data=new Map();
  const storage={getItem:key=>data.get(key),setItem:(key,value)=>data.set(key,value),removeItem:key=>data.delete(key)};
  assert.equal(restoreProject(projects,storage),'');
  rememberProject(repoPath,storage);
  assert.equal(restoreProject(projects,storage),repoPath);
  assert.equal(restoreProject([],storage),'');
  assert.equal(restoreProject(projects,storage),'');
  rememberProject(repoPath,storage);
  rememberProject('',storage);
  assert.equal(restoreProject(projects,storage),'');
  const denied={getItem(){throw Error('拒绝读取')},setItem(){throw Error('拒绝写入')}};
  assert.equal(restoreProject(projects,denied),'');
  assert.doesNotThrow(()=>rememberProject(repoPath,denied));
});

test('页面只响应指定快捷键，保存仅在有改动时生效，组合输入不触发',()=>{
  assert.equal(consoleShortcut({key:'k',ctrlKey:true},false),'project');
  assert.equal(consoleShortcut({key:'K',metaKey:true},false),'project');
  assert.equal(consoleShortcut({key:'s',metaKey:true},true),'save');
  assert.equal(consoleShortcut({key:'s',ctrlKey:true},false),null);
  assert.equal(consoleShortcut({key:'Escape'},false),'close');
  for(const key of ['k','s','Escape']){
    assert.equal(consoleShortcut({key,ctrlKey:true,isComposing:true},true),null);
    assert.equal(consoleShortcut({key,ctrlKey:true,keyCode:229},true),null);
  }
  assert.equal(consoleShortcut({key:'s',ctrlKey:true,shiftKey:true},true),null);
  assert.equal(consoleShortcut({key:'s',ctrlKey:true,altKey:true},true),null);
  assert.equal(consoleShortcut({key:'Escape',defaultPrevented:true},true),null);
});

test('项目保存保留已有覆盖，但不把未修改的继承项写成覆盖',()=>{
  const workflow={lanes:{builder:{model:'主模型',fallbacks:[]},advisor1:{model:'顾问'}},stepsEnabled:{gate:true}};
  const saved={workflow,trustLevel:'L2',maxReviewRounds:2};
  const draft=structuredClone(saved);
  draft.workflow.lanes.builder.fallbacks.push({model:'备用模型'});
  draft.trustLevel='L1';
  const prior={stepsEnabled:{gate:true}};
  assert.deepEqual(projectSettingsPatch(saved,draft,prior),{trustLevel:'L1',workflow:{stepsEnabled:{gate:true},lanes:{builder:{fallbacks:[{model:'备用模型'}]}}}});
  assert.deepEqual(projectSettingsPatch(saved,saved,prior),{});
  assert.deepEqual(prior,{stepsEnabled:{gate:true}});
});

test('更改预设时保留编辑器显示的拓扑，包括与旧预设相同的值',()=>{
  const topology={extraAdvisorMode:'off',stepsEnabled:{build:true},deliveryEnabled:{review:true}};
  const previous={workflow:{activePreset:'daily',...topology}};
  const draft={workflow:{activePreset:'dual',...topology}};
  const expected={activePreset:'dual',extraAdvisorMode:'off',stepsEnabled:{build:true}};
  assert.deepEqual(projectSettingsPatch(previous,draft,{}),{workflow:expected});
  const deliveryEnabled={release:true};
  assert.deepEqual(projectSettingsPatch(previous,draft,{deliveryEnabled}),{workflow:{...expected,deliveryEnabled}});
});

test('差量保存移除草稿删除的顶层及嵌套覆盖键，保留无关覆盖',()=>{
  const workflow={failover:{enabled:true},lanes:{builder:{model:'主模型',effort:'low'},advisor1:{model:'顾问'}}};
  const draft=structuredClone(workflow);
  delete draft.failover;
  delete draft.lanes.builder.effort;
  const prior=structuredClone(workflow);
  const patch=projectSettingsPatch({workflow},{workflow:draft},prior);
  assert.deepEqual(patch,{workflow:draft});
  assert.deepEqual(prior,workflow);
});

test('手动刷新只用最新快照替换干净且未发生保存的设置',()=>{
  let dirty=false,saving=false,version=2;
  const updates=[],next={projectOverride:{trustLevel:'L3'}};
  const flow={isDirty:()=>dirty,isSaving:()=>saving,getSettingsVersion:()=>version,setSettings:(...args)=>updates.push(args)};
  projectUi.refreshCleanSettings(flow,next,true,2);
  dirty=true;
  projectUi.refreshCleanSettings(flow,next,true,2);
  dirty=false;saving=true;
  projectUi.refreshCleanSettings(flow,next,true,2);
  saving=false;version++;
  projectUi.refreshCleanSettings(flow,next,true,2);
  assert.deepEqual(updates,[[next,true,false]]);
});

test('项目视图对来源未知的旧交接卡不发送项目路径',()=>{
  for(const action of ['handoff_claim','handoff_complete']){
    assert.deepEqual(projectUi.handoffCardArgs(action,{id:'旧卡',projectKnown:false},'测试',repoPath),{cardId:'旧卡',actor:'测试'});
    assert.deepEqual(projectUi.handoffCardArgs(action,{id:'项目卡'},'测试',repoPath),{cardId:'项目卡',actor:'测试',repoPath});
  }
});
