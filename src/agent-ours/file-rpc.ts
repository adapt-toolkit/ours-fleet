import type { AgentFileSource } from '../file-delivery/reference.js';
import { randomUUID } from 'node:crypto';
import type { FileExecutionContext } from '@ours.network/mcp/server';
import type { ToolRequestExtra } from '@ours.network/mcp/dist/types/mcp/tool.js';
import { MAX_CHUNK_BYTES, type Wire } from './wire.js';

/** Bridge refusals of a current-chat file that are safe to relay verbatim. */
const CHAT_FILE_REFUSAL = /^(INVALID_CHAT_FILE_PATH|CHAT_FILE_[A-Z_]{1,40}|FILE_EXCEEDS_20_MIB)$/;

/** Call-scoped callbacks carry no daemon credentials or upload receipts. */
export class FileCallbacks implements FileExecutionContext {
  private pending = new Map<
    string,
    { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  constructor(private readonly wire: Wire) {}
  receive(frame: any): void {
    if (frame?.kind !== 'fs-result' || typeof frame.id !== 'string')
      throw Error('INVALID_FILE_RESPONSE');
    const p = this.pending.get(frame.id);
    if (!p) throw Error('UNSOLICITED_FILE_RESPONSE');
    this.pending.delete(frame.id);
    clearTimeout(p.timer);
    if (frame.error) p.reject(Error(typeof frame.error === 'string' && CHAT_FILE_REFUSAL.test(frame.error) ? frame.error : 'AGENT_FILE_OPERATION_FAILED'));
    else p.resolve(frame.value);
  }
  close(): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(Error('FILE_BRIDGE_DISCONNECTED'));
    }
    this.pending.clear();
  }
  private async rpc(call: string, op: string, args: unknown, signal: AbortSignal): Promise<any> {
    signal.throwIfAborted();
    if (this.pending.size >= 64) throw Error('FILE_CALLBACK_LIMIT');
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (f: (v: any) => void) => (value: any) => {
        signal.removeEventListener('abort', abort);
        f(value);
      };
      const fail = (reason: Error) => {
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        clearTimeout(p.timer);
        finish(reject)(reason);
      };
      const abort = () => fail(Error('FILE_CALLBACK_ABORTED'));
      const timer = setTimeout(() => fail(Error('FILE_CALLBACK_TIMEOUT')), 30_000);
      timer.unref();
      this.pending.set(id, { resolve: finish(resolve), reject: finish(reject), timer });
      signal.addEventListener('abort', abort, { once: true });
      void this.wire
        .send({ kind: 'fs', id, call, op, args })
        .catch(() => fail(Error('FILE_BRIDGE_DISCONNECTED')));
    });
  }
  async canRead(path: string, extra: ToolRequestExtra): Promise<boolean> {
    return (await this.rpc(String(extra.requestId), 'probe', { path }, extra.signal)) === true;
  }
  async read(path: string, extra: ToolRequestExtra) {
    return this.openRead(path, extra);
  }
  /** Current-chat source: integrity-checked by the bridge, with its real path. */
  async readChatFile(path: string, extra: ToolRequestExtra) {
    return this.openRead(path, extra, true) as Promise<Awaited<ReturnType<FileCallbacks['read']>> & { path: string }>;
  }
  /** Owner-initiated read: a distinct call scope, without pretending to execute an MCP tool. */
  async readReference(path: string, signal: AbortSignal): Promise<AgentFileSource> {
    return this.openRead(path, {requestId: 'owner-file-' + randomUUID(), signal}, true) as Promise<AgentFileSource>;
  }
  private async openRead(path: string, extra: Pick<ToolRequestExtra, 'requestId' | 'signal'>, chat = false) {
    const call = String(extra.requestId),
      handle = randomUUID();
    const meta = await this.rpc(call, chat ? 'export-open' : 'read-open', { path, handle }, extra.signal);
    if (
      !meta ||
      typeof meta.filename !== 'string' ||
      !Number.isSafeInteger(meta.size) ||
      meta.size < 0 ||
      (chat && typeof meta.path !== 'string')
    )
      throw Error('INVALID_FILE_METADATA');
    let closed = false;
    const close = async () => {
      if (closed) return; closed = true;
      await this.rpc(call, 'close', { handle }, new AbortController().signal).catch(() => {});
    };
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          const chunk = await this.rpc(call, 'read', { handle }, extra.signal);
          if (chunk === null) {
            controller.close();
            return;
          }
          if (typeof chunk !== 'string' || chunk.length > Math.ceil(MAX_CHUNK_BYTES / 3) * 4)
            throw Error('INVALID_FILE_CHUNK');
          const bytes = Buffer.from(chunk, 'base64');
          if (bytes.length > MAX_CHUNK_BYTES) throw Error('FILE_CHUNK_TOO_LARGE');
          controller.enqueue(bytes);
        } catch (error) {
          controller.error(error);
          await close();
        }
      },
      cancel: close,
    });
    return { filename: meta.filename, size: meta.size, body, close, ...(chat ? { path: meta.path as string } : {}) };
  }
  async write(path: string, body: ReadableStream<Uint8Array>, extra: ToolRequestExtra) {
    const call = String(extra.requestId),
      handle = randomUUID();
    const reader = body.getReader();
    try {
      const resolved = await this.rpc(call, 'write-open', { path, handle }, extra.signal);
      if (typeof resolved !== 'string') throw Error('INVALID_FILE_PATH');
      let size = 0;
      for (;;) {
        extra.signal.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) break;
        for (let offset = 0; offset < chunk.value.length; offset += MAX_CHUNK_BYTES) {
          const bytes = chunk.value.subarray(offset, offset + MAX_CHUNK_BYTES);
          size += bytes.length;
          await this.rpc(
            call,
            'write',
            { handle, data: Buffer.from(bytes).toString('base64') },
            extra.signal,
          );
        }
      }
      await this.rpc(call, 'close', { handle }, extra.signal);
      return { path: resolved, size };
    } finally {
      await reader.cancel().catch(() => {});
      await this.rpc(call, 'close', { handle }, new AbortController().signal).catch(() => {});
    }
  }
}
