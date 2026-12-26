import { Database } from "bun:sqlite";
import { rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi, it, expect } from "vitest";
import {
  TcpTransport,
  SQLiteStorage,
  RaftState,
  RaftNode,
  MessageType,
} from "../../src";
import { createTestConfig } from "../shared/test-utils";

it("runs a three-node TCP cluster using per-node SQLite and no Redis connections", async () => {
  const root = await mkdtemp(join(tmpdir(), "raft-native-"));
  const ids = ["alpha", "beta", "gamma"];
  const endpoints = Object.fromEntries(
    ids.map((id) => [id, { host: "127.0.0.1", port: 0 }]),
  );
  const dbs = ids.map(
    (id) => new Database(join(root, `${id}.sqlite`), { create: true }),
  );
  const transports = ids.map((id) => new TcpTransport(id, endpoints));
  const values = ["", "", ""];
  const nodes = ids.map((nodeId, i) => {
    const config = createTestConfig({
      nodeId,
      clusterId: "native",
      peers: ids,
      electionTimeout: [4000, 8000],
      transport: transports[i]!,
      storage: new SQLiteStorage(dbs[i]!),
      redis: { host: "127.0.0.1", port: 1 },
    });
    config.network.snapshotChunkBytes = 32768;
    config.persistence = {
      ...config.persistence,
      walEnabled: false,
      dataDir: join(root, nodeId),
    };
    return new RaftNode<string>(config, {
      async apply(value) {
        values[i] += value;
      },
      async getSnapshotData() {
        return Buffer.from(values[i]!);
      },
      async applySnapshot(data) {
        values[i] = data.toString();
      },
    });
  });
  try {
    await Promise.all(nodes.map((n) => n.start()));
    ids.forEach((id, i) => {
      endpoints[id]!.port = transports[i]!.port!;
    });
    const leader = nodes[0]!;
    await leader.forceElection();
    expect(leader.getState()).toBe(RaftState.LEADER);
    await leader.appendLog("سلام");
    await vi.waitFor(() => expect(values).toEqual(["سلام", "سلام", "سلام"]));
    await nodes[2]!.stop();
    await leader.appendLog("x".repeat(90000));
    await leader.createSnapshot();
    const install = nodes[2]!.handleInstallSnapshot.bind(nodes[2]!);
    let dropped = false;
    const receive = vi
      .spyOn(nodes[2]!, "handleInstallSnapshot")
      .mockImplementation(async (request) => {
        const reply = await install(request);
        if (!dropped && request.offset === 32768) {
          dropped = true;
          throw new Error("Simulated lost acknowledgement");
        }
        return reply;
      });
    await nodes[2]!.start();
    await vi.waitFor(() => expect(values[2]?.length).toBe(90004), {
      timeout: 5000,
    });
    expect(
      receive.mock.calls.map(([r]) => [r.offset, r.data.length, r.done]),
    ).toEqual([
      [0, 32768, false],
      [32768, 32768, false],
      [0, 32768, false],
      [65536, 24472, true],
    ]);
    expect(await leader.read(() => values[0])).toBe(values[2]);
    expect(
      nodes.every((n) => Reflect.get(n, "storage").status === "wait"),
    ).toBe(true);
  } finally {
    await Promise.all(nodes.map((n) => n.stop()));
    dbs.forEach((db) => db.close());
    await rm(root, { recursive: true, force: true });
  }
  expect(transports.every((t) => t.port === undefined)).toBe(true);
}, 20000);

it("enforces TCP limits and cancellation before sending", async () => {
  const endpoints = { a: { host: "127.0.0.1", port: 0 } };
  expect(() => new TcpTransport("a", { a: { host: "", port: 99999 } })).toThrow(
    "configuration",
  );
  const transport = new TcpTransport("a", endpoints, 32);
  await transport.start(async () => ({ term: 1 }));
  try {
    const message = {
      from: "a",
      to: "a",
      clusterId: "test",
      type: MessageType.TIMEOUT_NOW_REQUEST,
      payload: { leaderId: "a", term: 1 },
    } as const;
    await expect(
      transport.request(message, new AbortController().signal),
    ).rejects.toThrow("too large");
    await expect(
      transport.request(message, AbortSignal.abort()),
    ).rejects.toThrow();
  } finally {
    await transport.stop();
  }
});
