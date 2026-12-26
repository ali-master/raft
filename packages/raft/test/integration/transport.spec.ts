import {
  SimpleSpanProcessor,
  InMemorySpanExporter,
  BasicTracerProvider,
} from "@opentelemetry/sdk-trace-base";
import { vi, it, expect } from "vitest";
import { rm, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RaftState, RaftNode, MessageType, MemoryStorage } from "../../src";
import type { RaftTransport, RaftReceiver } from "../../src";
import { createTestConfig } from "../shared/test-utils";

it("elects, replicates and reads over a supplied transport without Redis", async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  const bus = new Map<string, RaftReceiver>();
  const dir = await mkdtemp(join(tmpdir(), "raft-trans-"));
  const ids = ["a", "b", "c"];
  const values = [0, 0, 0];
  const nodes = ids.map((nodeId, i) => {
    const transport: RaftTransport = {
      async start(receive) {
        bus.set(nodeId, receive);
      },
      async stop() {
        bus.delete(nodeId);
      },
      async request(message, signal) {
        signal.throwIfAborted();
        const receiver = bus.get(message.to);
        if (!receiver) throw new Error("Offline");
        return receiver(message);
      },
    };
    const config = createTestConfig({
      nodeId,
      peers: ids,
      storage: new MemoryStorage(),
      transport,
      electionTimeout: [3000, 6000],
    });
    config.tracer = provider.getTracer("test");
    config.redis = { host: "127.0.0.1", port: 1 };
    config.persistence = {
      ...config.persistence,
      dataDir: join(dir, nodeId),
      walEnabled: false,
    };
    return new RaftNode<number>(config, {
      async apply(n) {
        values[i] = values[i]! + n;
      },
      async getSnapshotData() {
        return Buffer.from(String(values[i]));
      },
      async applySnapshot(data) {
        values[i] = Number(data.toString());
      },
    });
  });
  try {
    await Promise.all(nodes.map((n) => n.start()));
    await expect(
      bus.get("a")!({
        from: "b",
        to: "a",
        clusterId: "other",
        type: MessageType.VOTE_REQUEST,
        payload: {
          term: 10,
          candidateId: "b",
          lastLogIndex: 0,
          lastLogTerm: 0,
        },
      }),
    ).rejects.toThrow("destination");
    const leader = nodes[0]!;
    await leader.forceElection();
    expect(leader.getState()).toBe(RaftState.LEADER);
    await leader.appendLog(2);
    expect(await leader.read(() => values[0])).toBe(2);
    await vi.waitFor(() => expect(values).toEqual([2, 2, 2]));
    expect(nodes.every((n) => n.storage.status === "wait")).toBe(true);
    await nodes[1]!.stop();
    await leader.appendLog(3);
    await nodes[1]!.start();
    await vi.waitFor(() => expect(values).toEqual([5, 5, 5]));
  } finally {
    await Promise.all(nodes.map((n) => n.stop()));
    await rm(dir, { recursive: true, force: true });
  }
  expect(bus.size).toBe(0);
  await provider.forceFlush();
  const spans = exporter.getFinishedSpans();
  const server = spans.find(
    (s) =>
      s.name === "raft.append_entries" &&
      s.attributes["raft.node"] === "b" &&
      s.attributes["raft.peer"] === "a" &&
      s.parentSpanContext?.isRemote,
  );
  expect(server).toBeDefined();
  expect(
    spans.some(
      (s) =>
        s.spanContext().spanId === server!.parentSpanContext!.spanId &&
        s.spanContext().traceId === server!.spanContext().traceId,
    ),
  ).toBe(true);
  for (const span of spans)
    expect(Object.keys(span.attributes).sort()).toEqual([
      "raft.cluster",
      "raft.node",
      "raft.peer",
    ]);
  await provider.shutdown();
});
