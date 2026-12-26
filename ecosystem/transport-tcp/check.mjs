import assert from "node:assert/strict";
import { it } from "node:test";
import { MessageType } from "@usex/raft";
import { TcpTransport } from "@usex/raft-transport-tcp";
it("delivers a vote over a loopback tcp channel", async () => {
  const addresses = {
    a: { host: "127.0.0.1", port: 0 },
    b: { host: "127.0.0.1", port: 0 },
  };
  const a = new TcpTransport("a", addresses);
  const b = new TcpTransport("b", addresses);
  try {
    await b.start(async (request) => ({
      term: request.payload.term,
      voteGranted: request.from === "a",
      voterWeight: 1,
    }));
    addresses.b.port = b.port;
    await a.start(async () => {
      throw new Error("unexpected request");
    });
    const result = await a.request(
      {
        clusterId: "test",
        from: "a",
        to: "b",
        type: MessageType.VOTE_REQUEST,
        payload: { candidateId: "a", term: 3, lastLogTerm: 0, lastLogIndex: 0 },
      },
      AbortSignal.timeout(3000),
    );
    assert.equal(result.term, 3);
    assert.equal(result.voteGranted, true);
  } finally {
    await a.stop();
    await b.stop();
  }
});
