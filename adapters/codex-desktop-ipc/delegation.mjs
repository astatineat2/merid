const requireProof=ok=>{if(!ok)throw Error('未核实原生派活来源和原文')};
export function confirmedInput(turn,conversationId,method='send_message_to_thread'){
  const delegated=turn.items.filter(i=>i.type==='functionCallOutput'&&i.namespace==='codex_app'&&i.name===method);
  requireProof(delegated.length===1&&!delegated[0].output?.truncated);
  const match=delegated[0].output?.text?.match(/^\s*<codex_delegation>\s*<source_thread_id>([^<]+)<\/source_thread_id>\s*<input>([\s\S]*)<\/input>\s*<\/codex_delegation>\s*$/);
  requireProof(match&&match[1]===conversationId);
  return match[2].replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&');
}
