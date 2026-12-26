import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import {
  createHmac,
  randomBytes,
  randomFillSync,
  timingSafeEqual,
} from "node:crypto";
import { readFileSync } from "node:fs";
import process from "node:process";
import { QUICClient, QUICServer } from "@matrixai/quic";
async function run() {
  const { QuicTransport, MessageType } = await import(process.argv[2]);
  const key = readFileSync("key.pem");
    const cert = readFileSync("cert.pem");
  const sign = async (k, data) =>
    Uint8Array.from(
      createHmac("sha256", Buffer.from(k)).update(Buffer.from(data)).digest(),
    ).buffer;
  const server = new QUICServer({
    crypto: {
      key: randomBytes(32),
      ops: {
        sign,
        async verify(k, data, sig) {
          const expected = await sign(k, data);
          return (
            expected.byteLength === sig.byteLength &&
            timingSafeEqual(Buffer.from(expected), Buffer.from(sig))
          );
        },
      },
    },
    config: { key, cert },
  });
  const a = new QuicTransport("a");
    const b = new QuicTransport("b");
  server.addEventListener("EventQUICServerConnection", (e) =>
    b.attach("a", e.detail),
  );
  let client;
  const host = "127.0.0.1";
  try {
    await a.start(async () => ({ term: 1 }));
    await b.start(async (req) => ({
      term: req.payload.term,
      voteGranted: true,
      voterWeight: 1,
    }));
    await server.start({ host, port: 0 });
    client = await QUICClient.createQUICClient({
      host,
      localHost: host,
      port: server.port,
      serverName: "localhost",
      config: { ca: cert, verifyPeer: true },
      crypto: {
        ops: {
          async randomBytes(data) {
            randomFillSync(new Uint8Array(data));
          },
        },
      },
    });
    a.attach("b", client.connection);
    const reply = await a.request(
      {
        type: MessageType.VOTE_REQUEST,
        from: "a",
        to: "b",
        clusterId: "r",
        payload: { term: 2, candidateId: "a", lastLogIndex: 0, lastLogTerm: 0 },
      },
      AbortSignal.timeout(3000),
    );
    assert.deepEqual(reply, { term: 2, voteGranted: true, voterWeight: 1 });
    process.stdout.write("QUIC vote passed\n");
  } finally {
    await a.stop();
    await b.stop();
    await client?.destroy({ force: true });
    await server.stop({ force: true });
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
