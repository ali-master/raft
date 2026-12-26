import { it, expect } from "vitest";
import { TcpTransport, MessageType, messagePack, gzipCodec } from "../../src";
import type { WireCodec } from "../../src";
async function roundtrip(codec: WireCodec) {
  const peers = {
    a: { host: "127.0.0.1", port: 0 },
    b: { host: "127.0.0.1", port: 0 },
  };
  const a = new TcpTransport("a", peers, 8192, codec);
  const b = new TcpTransport("b", peers, 8192, codec);
  const data = Buffer.from([0, 255, 1, 2]);
  try {
    await a.start(async () => ({ term: 0 }));
    await b.start(async (request) => {
      if (request.type !== MessageType.INSTALL_SNAPSHOT)
        throw new Error("wrong method");
      expect(request.payload.data).toEqual(data);
      return { term: 2, nextOffset: data.length };
    });
    peers.b.port = b.port!;
    expect(
      await a.request(
        {
          clusterId: "r",
          from: "a",
          to: "b",
          type: MessageType.INSTALL_SNAPSHOT,
          payload: {
            leaderId: "a",
            term: 2,
            lastIncludedIndex: 3,
            lastIncludedTerm: 1,
            offset: 0,
            data,
            done: true,
          },
        },
        AbortSignal.timeout(2000),
      ),
    ).toEqual({ term: 2, nextOffset: 4 });
  } finally {
    await Promise.all([a.stop(), b.stop()]);
  }
}
it("sends a MessagePack frame in both directions", async () => {
  expect([0x81, 0xde, 0xdf]).toContain(messagePack.encode({ ok: true })[0]);
  await roundtrip(messagePack);
});

it("bounds both compressed and expanded messages", async () => {
  const codec = gzipCodec(messagePack);
  const input = { value: "a".repeat(4096) };
  const bytes = codec.encode(input);
  expect(bytes.length).toBeLessThan(256);
  expect(() => codec.decode(bytes, 256)).toThrow();
  expect(() => codec.encode(input, 256)).toThrow();
  expect(codec.decode(bytes, 8192)).toEqual(input);
  await roundtrip(codec);
});
