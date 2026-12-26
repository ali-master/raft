import { setTimeout as delay } from "node:timers/promises";
import type { RaftTransport, RaftRequest, RaftReceiver } from "../types";
import { MessageType } from "../constants";
import { jsonCodec, encodeRpc } from "./wire";
import type { WireCodec } from "./wire";

export class ThrottledTransport implements RaftTransport {
  private readonly queues = new Map<string, Promise<void>>();
  private running: AbortController | undefined;
  constructor(
    private readonly inner: RaftTransport,
    private readonly bytesPerSecond: number,
    private readonly codec: WireCodec = jsonCodec,
  ) {
    if (!Number.isSafeInteger(bytesPerSecond) || bytesPerSecond <= 0)
      throw new Error("Invalid replication rate");
  }
  async start(receive: RaftReceiver) {
    if (this.running) throw new Error("Already running");
    this.running = new AbortController();
    try {
      await this.inner.start(receive);
    } catch (error) {
      this.running = undefined;
      throw error;
    }
  }
  async request(message: RaftRequest, signal: AbortSignal) {
    if (!this.running) throw new Error("Stopped transport");
    const active = AbortSignal.any([signal, this.running.signal]);
    active.throwIfAborted();
    if (
      message.type === MessageType.INSTALL_SNAPSHOT ||
      (message.type === MessageType.APPEND_ENTRIES &&
        message.payload.entries.length > 0)
    ) {
      const size = encodeRpc(message, 0x7fffffff, this.codec).length;
      const ms = Math.ceil((size * 1000) / this.bytesPerSecond);
      if (ms > 2147483647) throw new Error("Replication delay too long");
      const peer = message.to;
      const previous = this.queues.get(peer) ?? Promise.resolve();
      const wait = previous.then(() =>
        delay(ms, undefined, { signal: active }),
      );
      const tail = wait.catch(() => {});
      this.queues.set(peer, tail);
      void tail.then(() => {
        if (this.queues.get(peer) === tail) this.queues.delete(peer);
      });
      let abort: () => void;
      const cancellation = new Promise<never>((_, reject) => {
        abort = () => reject(active.reason);
        active.addEventListener("abort", abort, { once: true });
      });
      await Promise.race([wait, cancellation]).finally(() =>
        active.removeEventListener("abort", abort),
      );
      active.throwIfAborted();
    }
    return this.inner.request(message, active);
  }
  async stop() {
    this.running?.abort();
    this.running = undefined;
    this.queues.clear();
    await this.inner.stop();
  }
}
