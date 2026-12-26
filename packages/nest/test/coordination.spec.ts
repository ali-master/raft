import { DiscoveryModule } from "@nestjs/core";
import { DistributedCronRegistry } from "../src/distributed-cron";
import {  Keyv } from "keyv";
import type {KeyvStoreAdapter} from "keyv";
import { Test } from "@nestjs/testing";
import { vi, it, expect } from "vitest";
import {
  RaftCoordination,
  DistributedLock,
  DistributedCron,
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
it("enforces semaphore capacity through handoff and ignores stale releases", async () => {
  const { cluster, service, services, machines } = await setup();
  try {
    const first = await service.acquire("jobs", 2, 30000);
    const second = await service.acquire("jobs", 2, 30000);
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(await service.acquire("jobs", 3, 30000)).toBeNull();
    const copy = new CoordinationStateMachine();
    const checkpoint = await machines[0]!.getSnapshotData();
    await copy.applySnapshot(checkpoint);
    expect(await copy.getSnapshotData()).toEqual(checkpoint);
    await cluster.nodes[0]!.transferLeadership("test-1");
    const next = services[1]!;
    expect(await next.acquire("jobs", 2, 30000)).toBeNull();
    expect(await next.release("jobs", first!.token)).toBe(true);
    const third = await next.acquire("jobs", 2, 30000);
    expect(third!.token).toBeGreaterThan(second!.token);
    expect(await next.release("jobs", first!.token)).toBe(false);
    expect(await next.acquire("jobs", 2, 30000)).toBeNull();
  } finally {
    await cluster.close();
  }
});
it("reclaims expired permits using leader timestamps", async () => {
  const { cluster, service } = await setup();
  try {
    await expect(service.acquire("jobs", 1, -1)).rejects.toThrow("TTL");
    await service.acquire("jobs", 1, 10);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await service.acquire("jobs", 1, 5000)).toBeTruthy();
  } finally {
    await cluster.close();
  }
});
it("serializes decorated work and exposes an increasing fence only inside the lock", async () => {
  const { cluster, service } = await setup();
  class Jobs {
    @DistributedLock("job", { ttl: 30000 })
    async run(work: (fence: number) => Promise<void>) {
      await work(service.currentFence("job"));
    }
  }
  const app = await Test.createTestingModule({
    providers: [
      Jobs,
      cluster.provider(),
      { provide: RaftCoordination, useValue: service },
    ],
  }).compile();
  try {
    const jobs = app.get(Jobs);
    let first = 0;
    await jobs.run(async (token) => {
      first = token;
      const other = vi.fn();
      await expect(jobs.run(other)).rejects.toThrow("unavailable");
      expect(other).not.toHaveBeenCalled();
    });
    expect(() => service.currentFence("job")).toThrow("No live");
    await expect(
      jobs.run(async () => {
        throw new Error("work failed");
      }),
    ).rejects.toThrow("work failed");
    await jobs.run(async (token) => {
      expect(token).toBeGreaterThan(first);
    });
  } finally {
    await app.close();
    await cluster.close();
  }
});
it("deduplicates scheduled slots across contenders, leadership changes and job errors", async () => {
  const { cluster, service, services, machines } = await setup();
  const run = vi.fn();
  try {
    const results = await Promise.all([
      service.runScheduled("jobs", 100, run),
      service.runScheduled("jobs", 100, run),
    ]);
    expect(results.sort()).toEqual([false, true]);
    await cluster.nodes[0]!.transferLeadership("test-1");
    const next = services[1]!;
    expect(await next.runScheduled("jobs", 100, run)).toBe(false);
    expect(await next.runScheduled("jobs", 99, run)).toBe(false);
    await expect(
      next.runScheduled("jobs", 101, () => {
        throw new Error("work failed");
      }),
    ).rejects.toThrow("work failed");
    expect(await next.runScheduled("jobs", 101, run)).toBe(false);
    expect(await next.runScheduled("jobs", 102, run)).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
    const copy = new CoordinationStateMachine();
    const bytes = await machines[1]!.getSnapshotData();
    await copy.applySnapshot(bytes);
    expect(await copy.getSnapshotData()).toEqual(bytes);
  } finally {
    await cluster.close();
  }
});
it("runs a cron job with a lock on the leader and stops the timer with Nest", async () => {
  const { cluster, services } = await setup();
  const calls: number[] = [];
  const apps: Array<{ close: () => Promise<void> }> = [];
  try {
    for (const i of [1, 0]) {
      class Job {
        @DistributedCron("* * * * * *", { name: "sync" })
        @DistributedLock("sync", { ttl: 5000 })
        async tick() {
          calls.push(i);
        }
      }
      const app = await Test.createTestingModule({
        imports: [DiscoveryModule],
        providers: [
          DistributedCronRegistry,
          cluster.provider(i),
          { provide: RaftCoordination, useValue: services[i] },
          Job,
        ],
      }).compile();
      apps.push(app);
      await app.init();
    }
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0), {
      timeout: 3200,
    });
    expect(calls.every((i) => i === 0)).toBe(true);
  } finally {
    for (const app of apps) await app.close();
    await cluster.close();
  }
  const count = calls.length;
  await new Promise((resolve) => setTimeout(resolve, 1100));
  expect(calls).toHaveLength(count);
});

it("rejects duplicate cron names before activating timers", async () => {
  const { cluster, service } = await setup();
  class Duplicate {
    @DistributedCron("* * * * * *", { name: "same" })
    one() {}
    @DistributedCron("* * * * * *", { name: "same" })
    two() {}
  }
  const app = await Test.createTestingModule({
    imports: [DiscoveryModule],
    providers: [
      DistributedCronRegistry,
      cluster.provider(),
      { provide: RaftCoordination, useValue: service },
      Duplicate,
    ],
  }).compile();
  try {
    await expect(app.init()).rejects.toThrow("Duplicate distributed job");
  } finally {
    await cluster.close();
  }
});
it("shares fixed window limits across leadership and restores consumed units", async () => {
  const { cluster, service, services, machines } = await setup();
  try {
    const results = await Promise.all([
      service.consume("api", 3, 30000, 2),
      service.consume("api", 3, 30000, 2),
    ]);
    expect(results.filter((x) => x.allowed)).toHaveLength(1);
    const copy = new CoordinationStateMachine();
    const bytes = await machines[0]!.getSnapshotData();
    await copy.applySnapshot(bytes);
    expect(await copy.getSnapshotData()).toEqual(bytes);
    await cluster.nodes[0]!.transferLeadership("test-1");
    const next = services[1]!;
    expect((await next.consume("api", 4, 30000)).allowed).toBe(false);
    expect(await next.consume("api", 3, 30000)).toEqual({
      allowed: true,
      remaining: 0,
    });
    expect((await next.consume("api", 3, 30000)).allowed).toBe(false);
    await expect(next.consume("api", 3, 30000, -1)).rejects.toThrow("Invalid");
    await next.consume("short", 1, 10);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await next.consume("short", 1, 10)).allowed).toBe(true);
  } finally {
    await cluster.close();
  }
});
it("integrates with Keyv including namespace clear, expiry and leadership transfer", async () => {
  const { cluster, service, services, machines } = await setup();
  const cache = (svc: RaftCoordination, namespace: string) => {
    const store: KeyvStoreAdapter = svc.cacheStore();
    return new Keyv({ store, namespace, throwOnErrors: true });
  };
  try {
    const a = cache(service, "a");
      const b = cache(service, "b");
    await a.set("k", { n: 2 });
    await b.set("k", false);
    expect(await a.get("k")).toEqual({ n: 2 });
    await a.clear();
    expect(await a.get("k")).toBeUndefined();
    expect(await b.get("k")).toBe(false);
    await a.set("temp", "expiring", 10);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(await a.get("temp")).toBeUndefined();
    const bytes = await machines[0]!.getSnapshotData();
    const copy = new CoordinationStateMachine();
    await copy.applySnapshot(bytes);
    expect(await copy.getSnapshotData()).toEqual(bytes);
    await cluster.nodes[0]!.transferLeadership("test-1");
    const next = cache(services[1]!, "b");
    expect(await next.get("k")).toBe(false);
    expect(await next.delete("k")).toBe(true);
    expect(await next.get("k")).toBeUndefined();
  } finally {
    await cluster.close();
  }
});
