import type { WritableStream, ReadableStream } from "node:stream/web";
import type { RaftTransport, RaftRequest, RaftReceiver } from "../types";
import {
  
  parseRequest,
  parseReply,
  jsonCodec,
  encodeRpc
} from "./wire";
import type {WireCodec} from "./wire";

interface Stream {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  cancel: (reason?: unknown) => void;
}
export interface QuicSession {
  newStream: (type: "bidi") => Stream;
  addEventListener: (type: string, handler: (event: Event) => void) => void;
  removeEventListener: (type: string, handler: (event: Event) => void) => void;
}
async function send(stream: Stream, frame: Buffer) {
  const writer = stream.writable.getWriter();
  try {
    await writer.write(frame);
    await writer.close();
  } finally {
    writer.releaseLock();
  }
}
export class QuicTransport implements RaftTransport {
  private readonly sessions = new Map<
    string,
    { connection: QuicSession; handler: (event: Event) => void }
  >();
  private readonly active = new Map<Stream, string>();
  private receiver: RaftReceiver | undefined;
  constructor(
    private readonly id: string,
    private readonly limit = 16 * 1024 * 1024,
    private readonly codec: WireCodec = jsonCodec,
  ) {
    if (!id || !Number.isSafeInteger(limit) || limit < 1 || limit > 0x7fffffff)
      throw new Error("Invalid QUIC configuration");
  }
  attach(peer: string, connection: QuicSession) {
    if (!peer || peer === this.id) throw new Error("Invalid QUIC peer");
    this.detach(peer);
    const handler = (event: Event) => {
      void this.accept(peer, (event as Event & { detail: Stream }).detail);
    };
    this.sessions.set(peer, { connection, handler });
    connection.addEventListener("EventQUICConnectionStream", handler);
  }
  detach(peer: string) {
    const entry = this.sessions.get(peer);
    if (!entry) return;
    entry.connection.removeEventListener(
      "EventQUICConnectionStream",
      entry.handler,
    );
    this.sessions.delete(peer);
    for (const [stream, id] of this.active) if (id === peer) stream.cancel();
  }
  private async read(stream: Stream) {
    const reader = stream.readable.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > this.limit) throw new Error("QUIC frame too large");
        if (value.length) chunks.push(Buffer.from(value));
      }
      if (!total) throw new Error("Empty QUIC frame");
      return this.codec.decode(Buffer.concat(chunks, total), this.limit);
    } finally {
      reader.releaseLock();
    }
  }
  private async accept(peer: string, stream: Stream) {
    this.active.set(stream, peer);
    const timer = setTimeout(() => stream.cancel(), 30000);
    try {
      const req = parseRequest(await this.read(stream));
      if (!this.receiver || req.from !== peer || req.to !== this.id)
        throw new Error("Unknown QUIC peer");
      await send(
        stream,
        encodeRpc(await this.receiver(req), this.limit, this.codec),
      );
    } catch {
      stream.cancel();
    } finally {
      clearTimeout(timer);
      this.active.delete(stream);
    }
  }
  async start(receive: RaftReceiver) {
    if (this.receiver) throw new Error("QUIC already listening");
    this.receiver = receive;
  }
  async request(message: RaftRequest, signal: AbortSignal) {
    signal.throwIfAborted();
    const session = this.sessions.get(message.to);
    if (!this.receiver || message.from !== this.id || !session)
      throw new Error("Unknown or stopped QUIC peer");
    const data = encodeRpc(message, this.limit, this.codec);
    const stream = session.connection.newStream("bidi");
    this.active.set(stream, message.to);
    const cancel = () => stream.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await send(stream, data);
      return parseReply(await this.read(stream), message);
    } catch (error) {
      cancel();
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
      this.active.delete(stream);
    }
  }
  async stop() {
    this.receiver = undefined;
    for (const id of this.sessions.keys()) this.detach(id);
  }
}
