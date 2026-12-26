import { Test } from "@nestjs/testing";
import { vi, it, expect } from "vitest";
import {
  RaftTransaction,
  createRaftTestCluster,
  AtomicStateMachine,
} from "../src";

it("publishes one atomic batch, discards rejected drafts and restores snapshots", async () => {
  const fresh = () =>
    new AtomicStateMachine(
      { amount: 5 },
      (draft, delta: number) => {
        draft.amount += delta;
        return draft.amount >= 0;
      },
      (delta) => {
        if (!Number.isInteger(delta)) throw new Error("Integer required");
      },
    );
  const machines: Array<ReturnType<typeof fresh>> = [];
  const cluster = await createRaftTestCluster<number[]>(() => {
    const m = fresh();
    machines.push(m);
    return m;
  });
  class Wallet {
    @RaftTransaction()
    async change(...deltas: number[]) {
      return deltas;
    }
  }
  try {
    const app = await Test.createTestingModule({
      providers: [Wallet, cluster.provider()],
    }).compile();
    try {
      const wallet = app.get(Wallet);
      const node = cluster.nodes[0]!;
      const before = node.getLastApplied();
      await expect(wallet.change()).rejects.toThrow("nonempty");
      await expect(wallet.change(1, 2.5)).rejects.toThrow("Integer");
      await wallet.change(3, -9);
      expect(machines[0]!.view().amount).toBe(5);
      await wallet.change(-2, 4);
      expect(node.getLastApplied()).toBe(before + 2);
      await vi.waitFor(() =>
        expect(machines.map((m) => m.view().amount)).toEqual([7, 7, 7]),
      );
      const restored = fresh();
      await restored.applySnapshot(await machines[0]!.getSnapshotData());
      expect(restored.view().amount).toBe(7);
    } finally {
      await app.close();
    }
  } finally {
    await cluster.close();
  }
});
