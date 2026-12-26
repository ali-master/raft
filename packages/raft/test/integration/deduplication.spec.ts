import { rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi, it, expect } from "vitest";
import { RaftNode, DeduplicatingStateMachine } from "../../src";
import { createTestConfig } from "../shared/test-utils";

function counter() {
  let count = 0;
  const inner = {
    apply: vi.fn(async (value: number) => {
      count += value;
    }),
    getSnapshotData: async () => Buffer.from(String(count)),
    applySnapshot: async (data: Buffer) => {
      count = Number(data.toString());
    },
  };
  return {
    inner,
    store: new DeduplicatingStateMachine(inner),
    value: () => count,
  };
}

const request = { clientId: "c", sequence: 1, command: 3 };

it("applies retries once across concurrent delivery and snapshot recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "raft-dedup-"));
  const id = dir.split("/").pop()!;
  const config = createTestConfig({ clusterId: id, nodeId: id, peers: [id] });
  config.persistence.dataDir = dir;
  let state = counter();
  let node = new RaftNode(config, state.store);
  try {
    await node.start();
    await node.forceElection();
    const before = node.getLog().getLastIndex();
    await expect(node.appendLog({ ...request, sequence: 0 })).rejects.toThrow(
      "positive",
    );
    expect(node.getLog().getLastIndex()).toBe(before);
    await Promise.all([node.appendLog(request), node.appendLog(request)]);
    expect(state.value()).toBe(3);
    await node.createSnapshot();
    await node.stop();
    state = counter();
    node = new RaftNode(config, state.store);
    await node.start();
    await node.forceElection();
    await node.appendLog(request);
    await node.appendLog({ ...request, sequence: 2 });
    await node.appendLog(request);
    await node.appendLog({ ...request, clientId: "other" });
    expect(state.value()).toBe(9);
    expect(state.inner.apply).toHaveBeenCalledTimes(2);
  } finally {
    await node.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

it("retains retry eligibility on application failure and rejects invalid snapshot sequences", async () => {
  const state = counter();
  state.inner.apply.mockRejectedValueOnce(new Error("not applied"));
  await expect(state.store.apply(request)).rejects.toThrow("not applied");
  await state.store.apply(request);
  await expect(
    state.store.applySnapshot(
      Buffer.from('{"version":1,"sequences":[["c",0]]}\n0'),
    ),
  ).rejects.toThrow("sequence");
  await state.store.apply(request);
  expect(state.value()).toBe(3);
});
