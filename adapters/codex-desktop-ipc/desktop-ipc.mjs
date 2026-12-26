import net from 'node:net';
import { randomUUID } from 'node:crypto';

export const desktopPlatformHint='Codex 桌面通道 B 仅支持 Windows（实验性），当前平台请使用通道 A（Codex CLI）。';
export function requireDesktopPlatform(platform=process.platform){
  if(platform!=='win32')throw Error(desktopPlatformHint);
}

// The same authenticated local coordination channel used by desktop windows.
// It submits a real user turn to the existing desktop owner, not a tool-result
// delegation and not a second CLI/app-server process. Never retry a mutation.
export class DesktopIpc {
  constructor({ path = '\\\\.\\pipe\\codex-ipc', timeoutMs = 20000 } = {}) {
    this.path = path; this.timeoutMs = timeoutMs;
    this.pending = new Map(); this.buffer = Buffer.alloc(0);
    this.clientId = 'initializing-client';
  }
  async connect() {
    requireDesktopPlatform();
    const socket = this.socket = net.createConnection(this.path);
    socket.on('data', chunk => this.receive(chunk));
    socket.on('error', error => this.fail(error));
    socket.on('close', () => this.fail(new Error('Desktop IPC connection closed')));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('Desktop IPC connect timed out')); }, 5000);
      socket.once('connect', () => { clearTimeout(timer); resolve(); });
      socket.once('error', error => { clearTimeout(timer); reject(error); });
    });
    const result = await this.request('initialize', { clientType: 'agent-orchestrator' }, { version: 0 });
    this.clientId = result.result.clientId;
    return this;
  }
  send(message) {
    const data = Buffer.from(JSON.stringify(message));
    const head = Buffer.alloc(4); head.writeUInt32LE(data.length);
    this.socket.write(Buffer.concat([head, data]));
  }
  receive(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const size = this.buffer.readUInt32LE(0);
      if (!size || size > 8 * 1024 * 1024) { this.fail(new Error('Invalid desktop IPC frame size')); this.close(); return; }
      if (this.buffer.length < size + 4) return;
      let message;
      try { message = JSON.parse(this.buffer.subarray(4, size + 4)); }
      catch { this.fail(new Error('Invalid desktop IPC JSON')); this.close(); return; }
      this.buffer = this.buffer.subarray(size + 4);
      if (message.type === 'response') {
        const pending = this.pending.get(message.requestId);
        if (!pending) continue;
        clearTimeout(pending.timer); this.pending.delete(message.requestId);
        if (message.resultType === 'success') pending.resolve(message);
        else { const error = new Error(message.error ?? 'Desktop request rejected'); error.name = 'DesktopToolError'; pending.reject(error); }
      } else if (message.type === 'client-discovery-request') {
        this.send({ type: 'client-discovery-response', requestId: message.requestId, response: { canHandle: false } });
      } else if (message.type === 'request') {
        this.send({ type: 'response', requestId: message.requestId, resultType: 'error', error: 'DSH bridge does not own desktop threads' });
      }
    }
  }
  request(method, params, { version = 1, targetClientId, timeoutMs = this.timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error(`Desktop ${method} timed out; do not resubmit without reconciliation`)); }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      try { this.send({ type: 'request', requestId, sourceClientId: this.clientId,
        version, method, params, targetClientId, timeoutMs }); }
      catch (error) { clearTimeout(timer); this.pending.delete(requestId); reject(error); }
    });
  }
  owner(threadId) {
    return this.request('thread-owner-discovery', { conversationId: threadId, hostId: 'local' });
  }
  async modelSettings(threadId, ownerId) {
    const response = await this.request('thread-follower-read-model-settings', { conversationId: threadId },
      { version: 1, targetClientId: ownerId });
    return response.result?.settings ?? null;
  }
  async startTurn(threadId, prompt, { ownerId, model, thinking, collaborationMode, clientUserMessageId = randomUUID(), images = [] } = {}) {
    const response = await this.request('thread-follower-start-turn', {
      conversationId: threadId,
      turnStart: { request: { threadId, input: [{ type: 'text', text: prompt, text_elements: [] }, ...images.map(path=>({type:'localImage',path}))],
        clientUserMessageId, ...(model ? { model } : {}), ...(thinking ? { effort: thinking } : {}),
        ...(collaborationMode ? { collaborationMode } : {}) },
      context: { inheritThreadSettings: true } },
    }, { version: 2, targetClientId: ownerId, timeoutMs: 30000 });
    const result = response.result?.result;
    return { threadId, transport: 'desktop-ipc-user-message', clientUserMessageId,
      deliveryMode: 'started',
      turnId: typeof result === 'string' ? result : result?.turn?.id ?? result?.turnId ?? null };
  }
  async steerTurn(threadId, prompt, { ownerId, cwd, clientUserMessageId = randomUUID(), images = [] } = {}) {
    const input = [{ type: 'text', text: prompt, text_elements: [] }, ...images.map(path=>({type:'localImage',path}))];
    const response = await this.request('thread-follower-steer-turn', {
      conversationId: threadId, clientUserMessageId, input,
      restoreMessage: { id: clientUserMessageId, cwd, context: { prompt, workspaceRoots: cwd ? [cwd] : [] } },
    }, { version: 1, targetClientId: ownerId, timeoutMs: 30000 });
    const result = response.result?.result;
    return { threadId, transport: 'desktop-ipc-user-message', clientUserMessageId,
      deliveryMode: 'steered', turnId: result?.turnId ?? result?.turn?.id ?? null };
  }
  async interruptTurn(threadId, expectedTurnId, ownerId) {
    if (!expectedTurnId) throw new Error('An exact turn id is required to stop a task');
    const response = await this.request('thread-follower-interrupt-turn', {
      conversationId: threadId, mode: 'user-stop', expectedTurnId,
    }, { version: 4, targetClientId: ownerId, timeoutMs: 30000 });
    return response.result?.result ?? response.result;
  }
  fail(error) {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
  }
  close() { this.socket?.destroy(); this.fail(new Error('Desktop IPC closed')); }
}
