import {redactData} from '../../core/redactor.mjs';

export const HOST_PROFILES = {
  antigravity: {id:'antigravity', capabilities:{longRun:{command:'/goal', prefixRe:/^\/goal\b/i, clipboard:true}}, brand:'gemini', askTool:'ask_question', mcpTool:'agent_orchestrate'},
  claude: {id:'claude', capabilities:{longRun:null}, brand:'claude', askTool:'AskUserQuestion', mcpTool:'mcp__codex-dual-bridge__agent_orchestrate'},
  codex: {id:'codex', capabilities:{longRun:null}, brand:'codex', askTool:null, mcpTool:'mcp__codex-dual-bridge__agent_orchestrate'},
};

export function parseHostFlag(argv) {
  let host = null;
  for (let i=0; i<argv.length; i++) {
    const arg=argv[i];
    if (arg !== '--host' && !arg.startsWith('--host=')) continue;
    const value = arg === '--host' ? argv[++i] : arg.slice('--host='.length);
    if (!Object.hasOwn(HOST_PROFILES,value) || (host && host !== value)) return {host:null,invalid:true};
    host=value;
  }
  return {host,invalid:false};
}

// Project only the inline prompt fields. Transcript paths are not inputs to the advisor.
const antigravity = {
  profile:HOST_PROFILES.antigravity,
  decode:({conversationId,lastUserInput,stage,recentUserTexts,cwd,batchCount}) => ({conversationId,userText:lastUserInput,stage,recentUserTexts,cwd,...(Number.isInteger(batchCount)?{batchCount}:{})}),
  // Do not add metadata: Antigravity's scrubMessage cannot handle that map.
  encode:result => result.silent ? '{}' : JSON.stringify(redactData({injectSteps:[{systemMessage:{systemMessage:result.text}}]})),
};
function promptSubmit(profile) {
  return {
    profile,
    decode:({session_id,prompt,cwd}) => ({conversationId:session_id,userText:prompt,cwd}),
    encode:result => result.silent ? '' : JSON.stringify(redactData({hookSpecificOutput:{hookEventName:'UserPromptSubmit',additionalContext:result.text}})),
  };
}
const codecs = {antigravity, claude:promptSubmit(HOST_PROFILES.claude), codex:promptSubmit(HOST_PROFILES.codex)};

export function resolveHostCodec(hostArg, parsedInput) {
  if (hostArg != null) return codecs[hostArg];
  const isPromptSubmit = parsedInput?.hook_event_name === 'UserPromptSubmit' ||
    (parsedInput && typeof parsedInput === 'object' && 'session_id' in parsedInput && 'prompt' in parsedInput && !('conversationId' in parsedInput));
  if (!isPromptSubmit) return antigravity;
  const isCodex = 'turn_id' in parsedInput || 'model' in parsedInput ||
    (typeof parsedInput.transcript_path === 'string' && /[\\/]\.codex[\\/]/i.test(parsedInput.transcript_path));
  return isCodex ? codecs.codex : codecs.claude;
}
