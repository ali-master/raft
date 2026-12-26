import { it, expect } from "vitest";
import {  MessageType, GrpcTransport } from "../../src";
import type {RaftRequest} from "../../src";
it("serves Grpc RPC, handles cancellation and restarts", async () => {
  const peers = {
    a: { host: "127.0.0.1", port: 0 },
    b: { host: "127.0.0.1", port: 0 },
  };
  const a = new GrpcTransport("a", peers);
    const b = new GrpcTransport("b", peers);
  const rpc: RaftRequest = {
    type: MessageType.VOTE_REQUEST,
    from: "a",
    to: "b",
    clusterId: "r",
    payload: { term: 1, candidateId: "a", lastLogIndex: 0, lastLogTerm: 0 },
  };
  try {
    await a.start(async () => ({ term: 0 }));
    await b.start(async (req) => ({
      term: req.payload.term,
      voteGranted: true,
      voterWeight: 1,
    }));
    peers.b.port = b.port!;
    expect(await a.request(rpc, AbortSignal.timeout(2000))).toMatchObject({
      voteGranted: true,
    });
    await expect(
      a.request({ ...rpc, to: "z" }, AbortSignal.timeout(500)),
    ).rejects.toThrow();
    await a.stop();
    await b.stop();
    await a.start(async () => ({ term: 0 }));
    peers.b.port = 0;
    await b.start(async () => new Promise(() => {}));
    peers.b.port = b.port!;
    await expect(a.request(rpc, AbortSignal.timeout(100))).rejects.toThrow();
  } finally {
    await Promise.all([a.stop(), b.stop()]);
  }
});
