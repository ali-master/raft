import { vi, it, expect } from "vitest";
import {
  RaftCoordination,
  createRaftTestCluster,
  CoordinationStateMachine,
} from "../src";

async function setup() {
  const machines: CoordinationStateMachine[] = [];
  const cluster = await createRaftTestCluster(() => {
    const machine = new CoordinationStateMachine();
    machines.push(machine);
    return machine;
  });
  const services = machines.map(
    (stateMachine, i) =>
      new RaftCoordination(cluster.nodes[i]!, { stateMachine }),
  );
  return { cluster, machines, services, service: services[0]! };
}
it("returns the caller's own increment, replicates and snapshots counters", async () => {
  const { cluster, service, machines, services } = await setup();
  try {
    const results = await Promise.all([
      service.increment("a"),
      service.increment("a"),
    ]);
    expect(results.sort()).toEqual([1, 2]);
    expect(await service.increment("a", -1)).toBe(1);
    await expect(service.increment("a", 0.5)).rejects.toThrow("Invalid");
    await expect(
      service.increment("a", Number.MAX_SAFE_INTEGER),
    ).rejects.toThrow("overflow");
    expect(await service.counter("a")).toBe(1);
    await expect(services[1]!.counter("a")).rejects.toThrow();
    await vi.waitFor(() =>
      expect(machines.map((m) => m.counter("a"))).toEqual([1, 1, 1]),
    );
    const restored = new CoordinationStateMachine();
    await restored.applySnapshot(await machines[0]!.getSnapshotData());
    expect(restored.counter("a")).toBe(1);
  } finally {
    await cluster.close();
  }
});
it("routes ordinary commands and checkpoints the wrapped application", async () => {
  let value = 0;
  const m = new CoordinationStateMachine({
    async apply(v) {
      value = Number(v);
    },
    async getSnapshotData() {
      return Buffer.from(String(value));
    },
    async applySnapshot(bytes) {
      value = Number(bytes.toString());
    },
  });
  await m.apply(7);
  const checkpoint = await m.getSnapshotData();
  await m.apply(3);
  await m.applySnapshot(checkpoint);
  expect(value).toBe(7);
  await expect(
    new CoordinationStateMachine().applySnapshot(checkpoint),
  ).rejects.toThrow("Incompatible");
});
it("continues issuing unique IDs across concurrent callers, checkpoints and leader changes", async () => {
  const { cluster, service, machines, services } = await setup();
  try {
    const batch = await Promise.all([
      service.nextId(),
      service.nextId(),
      service.nextId(),
    ]);
    expect(batch.sort()).toEqual([1, 2, 3]);
    await service.increment("global", -3);
    await vi.waitFor(async () =>
      expect(
        JSON.parse((await machines[1]!.getSnapshotData()).toString()).sequence,
      ).toBe(3),
    );
    await vi.waitFor(() => expect(machines[1]!.counter("global")).toBe(-3));
    const copy = new CoordinationStateMachine();
    await copy.applySnapshot(await machines[1]!.getSnapshotData());
    expect(await copy.getSnapshotData()).toEqual(
      await machines[1]!.getSnapshotData(),
    );
    await cluster.nodes[0]!.transferLeadership("test-1");
    expect(await services[1]!.nextId()).toBe(4);
  } finally {
    await cluster.close();
  }
});
