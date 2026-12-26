const targetFields = ['projectKey', 'taskId', 'agent', 'role'];
const requestFields = [...targetFields, 'version', 'requestId'];

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNullableId(value) {
  return value === null || isNonEmptyString(value);
}

export function targetKey(ref) {
  const parts = targetFields.map(field => ref?.[field]);
  if (!parts.every(isNonEmptyString)) {
    throw new TypeError('projectKey, taskId, agent, and role must be non-empty strings');
  }
  return JSON.stringify(parts);
}

export function decideDispatch(ref, record, snapshot) {
  if (!requestFields.every(field => isNonEmptyString(ref?.[field])) ||
      !isNullableId(ref.threadId)) {
    return 'pause';
  }

  let threadId = ref.threadId;
  if (record !== null) {
    if (!record || !requestFields.every(field => ref[field] === record[field]) ||
        !isNullableId(record.threadId) ||
        (threadId !== null && threadId !== record.threadId)) {
      return 'pause';
    }
    threadId = record.threadId;
  }

  if (!snapshot || snapshot.threadId !== threadId ||
      typeof snapshot.busy !== 'boolean' || snapshot.inputSource !== 'none' ||
      !isNullableId(snapshot.lastTurnId) ||
      snapshot.lastTurnId !== snapshot.expectedTurnId) {
    return 'pause';
  }

  switch (record === null ? 'queued' : record.status) {
    case 'queued':
      return snapshot.busy ? 'pause' : 'send';
    case 'sending':
    case 'submitted':
      return 'reconcile';
    case 'answered':
      return 'reuse';
    default:
      return 'pause';
  }
}
