import { Test } from "@nestjs/testing";
import { vi, it, expect } from "vitest";
import { RaftState, RAFT_NODE, createRaftTestCluster } from "../src";
it("injects a selected peer, isolates the leader and restores replication", async () => {
  const values = new Map<string, number>();
  const cluster = await createRaftTestCluster<number>((id) => ({
    async apply(value) {
      values.set(id, value);
    },
    async getSnapshotData() {
      return Buffer.from("0");
    },
    async applySnapshot() {},
  }));
  const app = await Test.createTestingModule({
    providers: [cluster.provider(1)],
  }).compile();
  try {
    expect(app.get(RAFT_NODE)).toBe(cluster.nodes[1]);
    expect(() => cluster.provider(9)).toThrow();
    const leader = cluster.nodes[0]!;
    expect(leader.getState()).toBe(RaftState.LEADER);
    cluster.isolate(0);
    await expect(leader.readIndex()).rejects.toThrow();
    cluster.heal();
    await leader.appendLog(7);
    await vi.waitFor(() => expect([...values.values()]).toEqual([7, 7, 7]));
  } finally {
    await app.close();
    await cluster.close();
  }
  expect(cluster.nodes.every((n) => !n.isRunning())).toBe(true);
});
