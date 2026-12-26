export function assessAnswer(answer, { prompt = '' } = {}) {
  const text = String(answer ?? '').trim();
  if (!text) return { successVerified: false, status: 'noResult', outcomeReason: 'The turn ended without a final answer.' };
  const conversational = prompt.length < 400
    && !/(?:不要|别|不得|不能).{0,6}(?:只|仅).{0,5}(?:回|说)/u.test(prompt)
    && /(?:仅回复|只(?:需)?回(?:复)?|连通性验证|测试消息|你在吗|在不在|^你好[。！!？?\s]*$)/u.test(prompt);
  if ((!conversational && text.length < 180 && /^(?:我在[。！!，,\s]|已收到测试消息)/u.test(text))
    || /^What would you like me to work on/iu.test(text)
    || /(?:请提供这次需要处理的具体问题|当前(?:聊天|消息).{0,50}(?:只有|仅有).{0,20}环境信息|before you supplied a task)/isu.test(text)) {
    return { successVerified: false, status: 'notExecuted', outcomeReason: 'The reply acknowledges a message or asks for a task despite an existing task.' };
  }
  if (/(?:428:\s*Email to be reverified|电子邮件或密码无效|登录认证阻塞|尚未完成.{0,30}(?:登录|认证)|blocked by policy)/iu.test(text)) {
    return { successVerified: false, status: 'blocked', outcomeReason: 'The answer reports an execution or authentication blocker.' };
  }
  return { successVerified: false, status: 'answered', outcomeReason: 'A final answer was received; task success has not been independently verified.' };
}

const option = value => value == null || value === '' ? null : String(value).trim() || null;

// Keep task overrides, per-thread remote defaults and desktop settings separate.
export function resolveSelection(args = {}, binding = {}, current = null) {
  const requestedModel = option(args.model), requestedThinking = option(args.thinking);
  const boundModel = option(binding.model);
  let model = requestedModel ?? boundModel;
  const thinking = requestedThinking ?? ((!requestedModel || requestedModel === boundModel) ? option(binding.thinking) : null);
  if (thinking && !model) model = current?.model ?? null;
  if (thinking && !model) throw new Error('Cannot resolve the target conversation model for this reasoning effort; inspect action=model first. No task was sent.');
  const expectedModel = model ?? current?.model ?? null;
  const expectedEffort = thinking ?? (expectedModel === current?.model ? current?.thinking ?? null : null);
  return { model, thinking, expectedModel, expectedEffort,
    selectionSource: requestedModel || requestedThinking ? 'task-override'
      : boundModel || thinking ? 'thread-binding' : 'desktop-inherited' };
}

export function validateSelection(model, thinking, catalog) {
  if (!catalog.has(model)) throw new Error(`Unknown Codex model "${model}". Available on this desktop: ${[...catalog.keys()].join(', ')}`);
  if (thinking && !(catalog.get(model) ?? []).includes(thinking)) {
    throw new Error(`Model "${model}" does not support reasoning effort "${thinking}". Supported: ${(catalog.get(model) ?? []).join(', ')}`);
  }
}
