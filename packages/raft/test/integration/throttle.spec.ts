import { vi, it, expect } from "vitest";
import { ThrottledTransport, MessageType } from "../../src";
import type { RaftRequest } from "../../src";
it("paces per peer while heartbeats bypass pending and cancelled transfers", async () => {
  const request = vi.fn(async () => ({ term: 1 }));
  const inner = { request, async start() {}, async stop() {} };
  expect(() => new ThrottledTransport(inner, 0)).toThrow();
  const transport = new ThrottledTransport(inner, 1024);
  const data: RaftRequest = {
    type: MessageType.INSTALL_SNAPSHOT,
    from: "a",
    to: "b",
    clusterId: "r",
    payload: {
      term: 1,
      leaderId: "a",
      lastIncludedTerm: 1,
      lastIncludedIndex: 1,
      data: Buffer.alloc(1024),
      offset: 0,
      done: true,
    },
  };
  const signal = AbortSignal.timeout(50);
  await transport.start(async () => ({ term: 1 }));
  const transfer = transport.request(data, signal);
  await transport.request(
    {
      from: "a",
      to: "b",
      clusterId: "r",
      type: MessageType.APPEND_ENTRIES,
      payload: {
        leaderId: "a",
        term: 1,
        entries: [],
        prevLogIndex: 0,
        prevLogTerm: 0,
        leaderCommit: 0,
      },
    },
    signal,
  );
  await expect(transfer).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(1);
  const pending = transport.request(data, AbortSignal.timeout(5000));
  const queued = transport.request(data, AbortSignal.timeout(30));
  await expect(queued).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(1);
  await transport.stop();
  await expect(pending).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(1);
});
it("dispatches data after its budget accrues", async () => {
  const request = vi.fn(async () => ({ term: 1 }));
  const t = new ThrottledTransport(
    { request, async start() {}, async stop() {} },
    16000,
  );
  await t.start(async () => ({ term: 1 }));
  const start = performance.now();
  const rpc: RaftRequest = {
    type: MessageType.INSTALL_SNAPSHOT,
    from: "a",
    to: "b",
    clusterId: "r",
    payload: {
      term: 1,
      leaderId: "a",
      lastIncludedTerm: 1,
      lastIncludedIndex: 1,
      data: Buffer.alloc(1200),
      offset: 0,
      done: true,
    },
  };
  await Promise.all([
    t.request(rpc, AbortSignal.timeout(2000)),
    t.request(rpc, AbortSignal.timeout(2000)),
  ]);
  expect(performance.now() - start).toBeGreaterThanOrEqual(195);
  expect(request).toHaveBeenCalledTimes(2);
  await t.stop();
});
