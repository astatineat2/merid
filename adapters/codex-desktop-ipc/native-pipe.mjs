import net from 'node:net';
import { randomUUID } from 'node:crypto';
import {requireDesktopPlatform} from './desktop-ipc.mjs';

export function pipeRpc(path, method, params, timeoutMs = 15000, connect = net.createConnection) {
  return new Promise((resolve, reject) => {
    if(connect===net.createConnection)requireDesktopPlatform();
    const id = randomUUID(); let buffer = Buffer.alloc(0); let settled = false;
    const socket = connect(path);
    const finish = (error, result) => {
      if (settled) return; settled = true; clearTimeout(deadline); socket.destroy();
      error ? reject(error) : resolve(result);
    };
    const deadline = setTimeout(() => finish(new Error('Desktop pipe timed out')), timeoutMs);
    socket.on('error', error => finish(error));
    socket.on('end', () => finish(new Error('Desktop closed the pipe')));
    socket.on('connect', () => {
      const data = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      const header = Buffer.alloc(4); header.writeUInt32LE(data.length);
      socket.write(Buffer.concat([header, data]));
    });
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = buffer.readUInt32LE(0);
        if (!length || length > 8 * 1024 * 1024) return finish(new Error('Desktop response exceeded 8 MiB'));
        if (buffer.length < length + 4) return;
        let response;
        try { response = JSON.parse(buffer.subarray(4, length + 4)); }
        catch { return finish(new Error('Invalid desktop JSON')); }
        buffer = buffer.subarray(length + 4);
        if (response.id !== id) continue;
        if (response.error) {
          const error = new Error(response.error.message); error.name = 'DesktopRpcError';
          return finish(error);
        }
        finish(null, response.result); return;
      }
    });
  });
}

export function unwrap(result) {
  const texts = (result?.contentItems ?? result?.content ?? []).filter(x => ['inputText','text'].includes(x.type)).map(x => x.text);
  if (result?.success === false || result?.isError) {
    const error = new Error(texts.join('\n') || 'Desktop tool failed'); error.name = 'DesktopToolError';
    throw error;
  }
  if (texts.length === 1) { try { return JSON.parse(texts[0]); } catch { return { message: texts[0] }; } }
  return { message: texts.join('\n') };
}

