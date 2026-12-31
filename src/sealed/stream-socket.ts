import { Duplex } from 'node:stream';
import type { Libp2p } from 'libp2p';

export type Connection = Awaited<ReturnType<Libp2p['dial']>>;
export type Stream = Awaited<ReturnType<Connection['newStream']>>;

/** Who is at the other end, as proven by the handshake. A request header cannot set it. */
export type SealedPeer =
  | { publicKey: string; deviceId: string; pairing?: undefined }
  | { publicKey: string; deviceId?: undefined; pairing: true };

/** How long the device may take to close its side after it has the whole answer. */
const CLOSE_GRACE_MS = 5_000;

/**
 * One sealed stream as a socket for `http.Server`. It pauses the stream while the server is not
 * reading, so a slow handler slows the device down instead of filling memory.
 */
export class SealedSocket extends Duplex {
  // `remoteAddress` stays undefined: the real peer is a device, and a loopback address could be
  // mistaken for local trust.
  constructor(
    private readonly stream: Stream,
    readonly sealed: SealedPeer,
  ) {
    super({ allowHalfOpen: true });
    stream.addEventListener('message', (event) => {
      if (this.destroyed) return;
      const data = event.data.subarray();
      const more = this.push(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
      if (!more && stream.readStatus === 'readable') stream.pause();
    });
    stream.addEventListener('end', () => {
      if (!this.destroyed) this.push(null);
    });
    stream.addEventListener('close', (event) => {
      if (event.error) this.destroy(event.error);
    });
  }

  override _read(): void {
    if (this.stream.readStatus === 'paused') this.stream.resume();
  }

  override _write(chunk: Buffer, _encoding: string, done: (error?: Error | null) => void): void {
    try {
      if (this.stream.send(chunk)) done();
      else this.stream.onDrain().then(() => done(), done);
    } catch (error) {
      done(error as Error);
    }
  }

  override _final(done: (error?: Error | null) => void): void {
    this.stream.close().then(() => done(), done);
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    const { stream } = this;
    if (error || !this.writableFinished) {
      stream.abort(error ?? new Error('Closed before the answer was complete'));
    } else if (stream.status === 'open' || stream.status === 'closing') {
      // Discard what still arrives; the device normally closes its side right away.
      if (stream.readStatus === 'paused') stream.resume();
      const timer = setTimeout(() => stream.abort(new Error('Not closed in time')), CLOSE_GRACE_MS);
      timer.unref();
      stream.addEventListener('close', () => clearTimeout(timer), { once: true });
    }
    done(error);
  }

  // The parts of `net.Socket` that Node's HTTP server and its users call.
  destroySoon(): void {
    if (this.writable) this.end();
    if (this.writableFinished) this.destroy();
    else this.once('finish', () => this.destroy());
  }
  setTimeout(): this {
    return this;
  }
  setNoDelay(): this {
    return this;
  }
  setKeepAlive(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
}
