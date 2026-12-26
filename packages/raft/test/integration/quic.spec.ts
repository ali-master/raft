import { TransformStream } from "node:stream/web";
import { it, expect } from "vitest";
import {  QuicTransport, MessageType } from "../../src";
import type {RaftRequest} from "../../src";
class Session extends EventTarget {
  peer!: Session;
  newStream() {
    const a = new TransformStream();
      const b = new TransformStream();
    const cancel = () => {
      void b.writable.abort().catch(() => {});
      void a.writable.abort().catch(() => {});
    };
    this.peer.dispatchEvent(
      new CustomEvent("EventQUICConnectionStream", {
        detail: { readable: a.readable, writable: b.writable, cancel },
      }),
    );
    return { readable: b.readable, writable: a.writable, cancel };
  }
}
it("runs concurrent QUIC streams and detaches stopped peers", async () => {
  const x = new Session();
    const y = new Session();
  x.peer = y;
  y.peer = x;
  const a = new QuicTransport("a");
    const b = new QuicTransport("b");
  a.attach("b", x);
  b.attach("a", y);
  await a.start(async () => ({ term: 1 }));
  await b.start(async (req) => ({ term: req.payload.term }));
  const call = (term: number) =>
    a.request(
      {
        type: MessageType.TIMEOUT_NOW_REQUEST,
        from: "a",
        to: "b",
        clusterId: "r",
        payload: { term, leaderId: "a" },
      } as RaftRequest,
      AbortSignal.timeout(2000),
    );
  try {
    expect(await Promise.all([call(2), call(3)])).toEqual([
      { term: 2 },
      { term: 3 },
    ]);
    b.detach("a");
    b.attach("unknown", y);
    await expect(call(4)).rejects.toThrow();
    a.detach("b");
    await expect(call(5)).rejects.toThrow("peer");
  } finally {
    await a.stop();
    await b.stop();
  }
});
