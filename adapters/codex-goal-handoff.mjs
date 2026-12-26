import { isAbsolute, parse, resolve, sep } from 'node:path';
import { isDeepStrictEqual, types } from 'node:util';
import { makeHandoff } from '../core/handoff-protocol.mjs';

const sessionPattern = /^[A-Za-z0-9_-]{1,128}$/;
const stageLabels = { execute: '执行', verify: '验证' };
const checkLabels = { test: '测试', review: '审查' };

function invalid() {
  return Object.assign(Error('目标助手交接参数或证据无效'), { code: 'INVALID_GOAL_HANDOFF' });
}

function unconfirmed() {
  return Object.assign(Error('无法核实目标助手交接已写入'), { code: 'GOAL_HANDOFF_UNCONFIRMED' });
}

function verifiedPacket(input) {
  if (!input || typeof input !== 'object' || types.isProxy(input) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw invalid();
  const fields = {};
  for (const key of Reflect.ownKeys(input)) {
    const field = Object.getOwnPropertyDescriptor(input, key);
    if (typeof key !== 'string' || !field.enumerable || !Object.hasOwn(field, 'value')) throw invalid();
    Object.defineProperty(fields, key, field);
  }
  const { version, eventId, digest, ...fact } = fields;
  const packet = makeHandoff(fact);
  if (version !== packet.version || eventId !== packet.eventId || digest !== packet.digest ||
      !Number.isSafeInteger(packet.goalRevision + 1)) throw invalid();
  return packet;
}

function verifyInput(ledger, options) {
  try {
    const { projectRoot, sessionId, packet: input, decision } = options;
    if (typeof ledger?.readGoal !== 'function' || typeof ledger?.updateGoal !== 'function' ||
        typeof projectRoot !== 'string' || !isAbsolute(projectRoot) || projectRoot.includes('\0') ||
        (sep === '\\' && parse(projectRoot).root.length < 2) ||
        typeof sessionId !== 'string' || !sessionPattern.test(sessionId)) throw invalid();
    const packet = verifiedPacket(input);
    const checks = new Map(packet.checks.map(check => [check.id, check]));
    const enough = checks.get('test')?.outcome === 'passed' && checks.get('review')?.outcome === 'passed' &&
      !packet.checks.some(check => check.outcome === 'failed');
    if (decision !== (enough ? 'suggest_review' : 'insufficient')) throw invalid();
    return { locator: { projectRoot: resolve(projectRoot), sessionId }, packet, checks, enough };
  } catch {
    throw invalid();
  }
}

function makeVerification({ packet, checks, enough }, stage) {
  const blockers = [];
  const rows = Object.entries(checkLabels).map(([id, command]) => {
    const check = checks.get(id);
    if (!check) blockers.push('缺少' + command + '证据');
    else if (check.outcome === 'not_run') blockers.push(command + '未运行');
    else if (check.outcome === 'failed') blockers.push(command + '失败');
    return {
      command,
      outcome: check?.outcome ?? 'not_run',
      evidence: 'commit=' + packet.commit + (check ? '，evidenceRef=' + check.evidenceRef : '，无此检查的证据引用')
    };
  });
  if (packet.checks.some(check => !Object.hasOwn(checkLabels, check.id) && check.outcome === 'failed'))
    blockers.push('另有交付检查失败');
  return {
    summary: [
      '交付阶段：' + stageLabels[stage] + '。结果：' + (enough ? '测试与审查通过' : '交付证据不足') + '。',
      '阻碍：' + (blockers.join('、') || '交付检查未报告阻碍') + '。仅本任务交付待复核。',
      'eventId=' + packet.eventId,
      'digest=' + packet.digest
    ].join('\n'),
    checks: rows
  };
}

function makeOperation(input, stage, progress) {
  if (!Object.hasOwn(stageLabels, stage) || typeof progress?.summary !== 'string' ||
      typeof progress.nextStep !== 'string') throw unconfirmed();
  return {
    type: 'set_stage', stage,
    summary: progress.summary.trim() ? progress.summary : '任务 ' + input.packet.taskId + ' 的交付证据已收到。',
    nextStep: progress.nextStep,
    verification: makeVerification(input, stage)
  };
}

function scopedRecord(response, locator) {
  const record = response?.record;
  if (record?.projectRoot !== locator.projectRoot || record.sessionId !== locator.sessionId ||
      !Number.isSafeInteger(record.revision) || record.revision < 1 || !Array.isArray(record.history))
    throw unconfirmed();
  return record;
}

function persistedRevision(record, input, submitted) {
  const { packet } = input;
  const target = packet.goalRevision + 1;
  const marker = 'eventId=' + packet.eventId;
  const matches = record.history.filter(entry => {
    const verification = entry?.after?.verification;
    const summary = typeof verification === 'string' ? verification : verification?.summary;
    return typeof summary === 'string' && summary.includes(marker);
  });
  if (!matches.length) return;
  const [entry] = matches;
  if (matches.length !== 1 || record.revision < target || entry.revision !== target || entry.type !== 'set_stage')
    throw unconfirmed();
  const { stage, progress } = entry.before ?? {};
  const operation = makeOperation(input, stage, progress);
  if ((submitted && !isDeepStrictEqual(submitted, operation)) || !isDeepStrictEqual(entry.after, {
    stage, progress: { summary: operation.summary, nextStep: operation.nextStep },
    verification: operation.verification
  })) throw unconfirmed();
  return target;
}

export async function deliverGoal(ledger, options) {
  const input = verifyInput(ledger, options);
  const { locator, packet } = input;
  const read = async () => scopedRecord(await ledger.readGoal({ ...locator }), locator);
  try {
    const record = await read();
    const existing = persistedRevision(record, input);
    if (existing !== undefined) return { status: 'already_applied', revision: existing };
    if (record.revision !== packet.goalRevision) return { status: 'stale' };
    if (!Object.hasOwn(stageLabels, record.stage)) return { status: 'inactive' };
    const operation = makeOperation(input, record.stage, record.progress);
    let acknowledged = false;
    try {
      const response = await ledger.updateGoal({
        ...locator, expectedRevision: packet.goalRevision, operation: structuredClone(operation)
      });
      acknowledged = persistedRevision(scopedRecord(response, locator), input, operation) !== undefined;
    } catch {
      // The write may have reached durable storage despite an uncertain reply.
    }
    const revision = persistedRevision(await read(), input, operation);
    if (revision === undefined) throw unconfirmed();
    return { status: acknowledged ? 'applied' : 'already_applied', revision };
  } catch {
    throw unconfirmed();
  }
}
