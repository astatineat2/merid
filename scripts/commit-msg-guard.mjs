import {resolve,join} from 'node:path';
import {readJson} from '../core/task-store.mjs';
import {stateHome,localConfig,resolveConfigDir} from '../adapters/adapter-contract.mjs';
import {normalizeWorkflow} from '../core/workflow-engine.mjs';
import {RunLedger} from '../core/run-ledger.mjs';
import {checkCommitGuard} from '../core/git-guard.mjs';
import {redact} from '../core/redactor.mjs';
try{
  const repoPath=process.cwd();
  // Prefer the pinned absolute configDir passed by the installed hook; never read policy from the target repo.
  const dir=resolveConfigDir({configDir:process.argv[3]});
  const pipeline=await readJson(join(dir,'pipeline.json'),null)??await readJson(join(dir,'pipeline.default.json'),{});
  const home=stateHome(await localConfig(join(dir,'config.json')));
  const result=await checkCommitGuard({repoPath,commitMessageFile:resolve(process.argv[2]),reviewConfig:normalizeWorkflow(pipeline.workflow).delivery.review,stateHome:home,ledger:new RunLedger(home)});
  if(!result.allow){console.error(redact(result.message));process.exitCode=1}
}catch(e){console.error(redact('无法核实提交：'+e.message));process.exitCode=1}
