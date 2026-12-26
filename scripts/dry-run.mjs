import {resolveConfigDir} from '../adapters/adapter-contract.mjs';
import {pathToFileURL} from 'node:url';
import {foldStages} from '../core/pipeline-engine.mjs';
import {compilePrompt} from '../core/prompt-compiler.mjs';
import {loadPipeline} from '../hosts/mcp-server.mjs';

export function parseDryRunArgs(argv){
  const out={preset:null,goal:'Demo task',mode:'append',configDir:resolveConfigDir()};
  for(let i=0;i<argv.length;i++){
    const a=argv[i];
    if(a==='--preset'&&argv[i+1])out.preset=argv[++i];
    else if(a==='--goal'&&argv[i+1])out.goal=argv[++i];
    else if(a==='--mode'&&argv[i+1])out.mode=argv[++i];
    else if(a==='--config-dir'&&argv[i+1])out.configDir=resolveConfigDir({configDir:argv[++i]});
  }
  return out;
}

export async function runDryRun({preset,goal='Demo task',mode='append',configDir=resolveConfigDir()}={}){
  const {source,pipeline}=await loadPipeline(configDir);
  const presetName=preset||pipeline.defaultPreset||'p1';
  const stages=pipeline.presets?.[presetName];
  if(!stages)throw Error(`Unknown preset: ${presetName}`);
  const groups=foldStages(stages);
  const ir={goal,scope:['src/'],forbidden:['.env'],rejected:[],acceptance:['npm test'],context:'dry-run preview'};
  const compiled=[];
  for(const group of groups){
    const res=await compilePrompt({agent:group.agent,slot:group.stages[0].slot,ir,configDir,mode});
    compiled.push({
      agent:group.agent,
      slots:group.stages.map(s=>s.slot),
      foldedCount:group.stages.length,
      templateSource:res.source??`defaults/${group.agent}.md`,
      warnings:res.warnings,
      prompt:res.prompt,
    });
  }
  return {
    dryRun:true,
    pipelineSource:source,
    preset:presetName,
    trustLevel:pipeline.trustLevel,
    maxReviewRounds:pipeline.maxReviewRounds,
    stageCount:stages.length,
    foldedGroupCount:groups.length,
    groups:compiled,
  };
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const opts=parseDryRunArgs(process.argv.slice(2));
    console.log(JSON.stringify(await runDryRun(opts),null,2));
  }catch(e){
    console.error(JSON.stringify({error:e.message}));
    process.exitCode=1;
  }
}
