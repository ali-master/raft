import "reflect-metadata";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Injectable } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { ModuleRef } from "@nestjs/core";
import { PlaygroundStateMachine } from "../src/playground-state-machine";
import type { TestingModule } from "@nestjs/testing";
import { EventEmitterModule } from "@nestjs/event-emitter";
import { LogLevel, RaftEngine } from "@usex/raft";
import {
  RaftModule,
  RaftService,
  OnLeaderElected,
  OnLogCommitted,
  AdaptiveConsensusService,
} from "@usex/raft-nestjs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getGlobalRedisContext } from "../../test/shared/test-setup";
import { SharedModule } from "../src/shared/shared.module";
import { DistributedCacheService } from "../src/scenarios/distributed-cache/distributed-cache.service";
import { CacheEventHandler } from "../src/scenarios/distributed-cache/cache-event.handler";
import { LockService } from "../src/scenarios/lock-service/lock-service.service";
import { LockEventHandler } from "../src/scenarios/lock-service/lock-event.handler";
import { TaskQueueService } from "../src/scenarios/task-queue/task-queue.service";
import { TaskEventHandler } from "../src/scenarios/task-queue/task-event.handler";
import { GameServerService } from "../src/scenarios/game-server/game-server.service";
import { GameEventHandler } from "../src/scenarios/game-server/game-event.handler";
import { MonitoringService } from "../src/scenarios/monitoring/monitoring.service";

@Injectable()
class EventProbe {
  leaders: unknown[] = [];
  commits: unknown[] = [];

  @OnLeaderElected()
  onLeader(event: unknown) {
    this.leaders.push(event);
  }

  @OnLogCommitted()
  onCommit(event: unknown) {
    this.commits.push(event);
  }
}

describe("Nest playground: committed application data", () => {
  let module: TestingModule;
  let raft: RaftService;
  let dataDir: string;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "raft-nest-audit-"));
    const { container } = getGlobalRedisContext();
    const config = RaftEngine.createDefaultConfiguration("audit-node", dataDir);
    config.redis = {
      ...config.redis,
      host: container.getHost(),
      port: container.getMappedPort(6379),
      keyPrefix: `${dataDir}:`,
    };
    config.persistence = { ...config.persistence, dataDir };
    config.logging = {
      ...config.logging,
      level: LogLevel.ERROR,
      enableConsole: false,
    };
    config.electionTimeout = [10000, 20000];
    config.peers = [config.nodeId];
    module = await Test.createTestingModule({
      imports: [
        EventEmitterModule.forRoot(),
        RaftModule.forRootAsync({
          isGlobal: true,
          inject: [ModuleRef],
          useFactory: (modules: ModuleRef) => ({
            ...config,
            stateMachine: new PlaygroundStateMachine(modules),
          }),
        }),
        SharedModule,
      ],
      providers: [
        EventProbe,
        DistributedCacheService,
        CacheEventHandler,
        LockService,
        LockEventHandler,
        TaskQueueService,
        TaskEventHandler,
        GameServerService,
        GameEventHandler,
        MonitoringService,
      ],
    }).compile();
    await module.init();
    raft = module.get(RaftService);
    await raft.forceElection();
  });

  afterAll(async () => {
    await module?.close();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it("delivers actual election and commit events to decorated handlers", async () => {
    const probe = module.get(EventProbe);
    const before = probe.commits.length;
    await raft.propose({ audit: true });
    expect.soft(probe.leaders.length).toBeGreaterThan(0);
    expect(probe.commits).toHaveLength(before + 1);
    expect(probe.commits.at(-1)).toMatchObject({
      type: "log_applied",
      data: { index: raft.getNode()!.getLastApplied() },
    });
  });

  it("reads a cache value after the write is committed", async () => {
    const cache = module.get(DistributedCacheService);
    const apply = vi.spyOn(cache, "applyOperation");
    await cache.set("committed", { value: 42 });
    expect(apply).toHaveBeenCalledTimes(1);
    apply.mockRestore();
    const machine = new PlaygroundStateMachine(module.get(ModuleRef));
    const data = await machine.getSnapshotData();
    await cache.delete("committed");
    expect(await cache.get("committed")).toBeNull();
    await machine.applySnapshot(data);
    expect(await cache.get("committed")).toEqual({ value: 42 });
  });

  it("records ownership before a successful lock acquisition returns", async () => {
    const locks = module.get(LockService);
    const acquired = await locks.acquireLock({
      resource: "committed-lock",
      owner: "alice",
    });
    expect(locks.getLock(acquired.resource)?.owner).toBe("alice");
  });

  it("grants one concurrent lock and restores owner and renewal data", async () => {
    const locks = module.get(LockService);
    const resource = "contended";
    const results = await Promise.allSettled(
      ["alice", "bob"].map((owner) =>
        locks.acquireLock({ resource, owner, ttl: 60 }),
      ),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    const { owner, acquisitionId } = locks.getLock(resource)!;
    const renewed = await locks.renewLock(resource, owner);
    expect(renewed.renewCount).toBe(1);
    locks.applyOperation({ type: "EXPIRE", resource, timestamp: Date.now() });
    const machine = new PlaygroundStateMachine(module.get(ModuleRef));
    const data = await machine.getSnapshotData();
    await locks.releaseLock(resource, owner);
    expect(locks.getLock(resource)).toBeUndefined();
    await machine.applySnapshot(data);
    expect(locks.getLocksByOwner(owner)).toContainEqual(renewed);
    expect(locks.getLock(resource)?.acquisitionId).toBe(acquisitionId);
  });

  it("stores a newly created task and allows it to be assigned", async () => {
    const queue = module.get(TaskQueueService);
    const task = await queue.createTask("audit", { value: 42 });
    expect(queue.getTask(task.id)?.payload).toEqual({ value: 42 });
    const assignments = await Promise.all(
      ["a", "b"].map((worker) => queue.assignNextTask(worker)),
    );
    const winners = assignments.filter(Boolean);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.id).toBe(task.id);
    const worker = winners[0]!.assignedTo!;
    const machine = new PlaygroundStateMachine(module.get(ModuleRef));
    const data = await machine.getSnapshotData();
    await queue.completeTask(task.id, worker, "done");
    expect(queue.getTasksByWorker(worker)).toHaveLength(0);
    await machine.applySnapshot(data);
    expect(queue.getTasksByWorker(worker)).toEqual(winners);
  });

  it("stores a created game and accepts a player", async () => {
    const games = module.get(GameServerService);
    const game = await games.createGame("Audit game", 2);
    expect(games.getGame(game.id)?.name).toBe("Audit game");
    await games.joinGame(game.id, "alice", "Alice");
    expect(games.getGame(game.id)?.players.has("alice")).toBe(true);
    const results = await Promise.allSettled(
      ["bob", "chris"].map((id) => games.joinGame(game.id, id, id)),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    const machine = new PlaygroundStateMachine(module.get(ModuleRef));
    const data = await machine.getSnapshotData();
    await games.leaveGame(game.id, "alice");
    await machine.applySnapshot(data);
    expect(games.getPlayerGames("alice")?.players.size).toBe(2);
    expect(
      games.getGame(game.id)?.players.get("alice")?.joinedAt,
    ).toBeInstanceOf(Date);
  });

  it("derives cache expiry from the committed command timestamp", async () => {
    const cache = module.get(DistributedCacheService);
    cache.applyOperation({
      type: "SET",
      key: "expired-at-source",
      value: "old",
      ttl: 1,
      timestamp: Date.now() - 10000,
    });
    expect(await cache.get("expired-at-source")).toBeNull();
    expect(await cache.keys()).not.toContain("expired-at-source");
    const timestamp = Date.now();
    await cache.set("expired-at-source", "fresh", 60);
    cache.applyOperation({
      type: "EXPIRE",
      key: "expired-at-source",
      timestamp,
    });
    expect(await cache.get("expired-at-source")).toBe("fresh");
  });

  it("keeps queue dates usable after the Redis JSON wire round trip", async () => {
    const queue = module.get(TaskQueueService);
    const task = await queue.createTask("wire", {});
    queue.applyOperation(
      JSON.parse(
        JSON.stringify({
          type: "CREATE",
          task: { ...task, id: "wire-copy" },
          timestamp: Date.now(),
        }),
      ),
    );
    expect(queue.getTask("wire-copy")?.createdAt).toBeInstanceOf(Date);
  });

  it("reports the actual Raft term and commit index", async () => {
    await raft.propose({ metric: true });
    const metrics = await module.get(MonitoringService).getRaftMetrics();
    const node = raft.getNode()!;
    expect.soft(metrics.term).toBe(node.getCurrentTerm());
    expect(metrics.commitIndex).toBe(node.getCommitIndex());
    expect(metrics.logIndex).toBe(node.getLog().getLastIndex());
    expect(metrics.appliedEntries).toBe(node.getLastApplied());
    expect(metrics.replicationLag).toEqual({});
    const monitor = module.get(MonitoringService);
    expect(await monitor.getClusterHealth()).toMatchObject({
      healthy: true,
      electionCount: 1,
    });
    const before = await monitor.getApplicationMetrics();
    await module.get(DistributedCacheService).get("missing-metric");
    const after = await monitor.getApplicationMetrics();
    expect(after.cache.misses).toBe(before.cache.misses + 1);
    expect(after.cache.hits).toBe(before.cache.hits);
  });

  async function adaptToSlowNetwork(learningRate = 1) {
    const service = module.get(AdaptiveConsensusService);
    await service.updateConfiguration({
      enabled: true,
      learningRate,
      latencyThreshold: 0,
      minElectionTimeout: 150,
      maxElectionTimeout: 2000,
    });
    const algorithm = service.getAdaptiveAlgorithm("audit-node")!;
    const collector = raft.getNode()!.getMetricsCollector();
    collector.recordReplication(1000, false);
    await service.forceAdaptation("audit-node");
    return { service, algorithm };
  }

  it("measures latency, jitter and failures without reusing stale samples", () => {
    const collector = raft.getNode()!.getMetricsCollector();
    collector.takeAdaptiveSample();
    collector.recordReplication(10, false);
    collector.recordReplication(30, false);
    collector.recordReplication(40, true);
    collector.recordCommit(17);
    const sample = collector.takeAdaptiveSample()!;
    expect(sample.network.averageLatency).toBe(20);
    expect(sample.network.jitter).toBe(10);
    expect(sample.cluster.failureRate).toBeCloseTo(1 / 3);
    expect(sample.cluster.consensusTime).toBe(17);
    expect(collector.takeAdaptiveSample()).toBeUndefined();
  });

  it.each([0.1, 1])(
    "keeps adaptive election timeouts within configured bounds at rate %d",
    async (rate) => {
      const { algorithm } = await adaptToSlowNetwork(rate);
      const { electionTimeout, heartbeatInterval } =
        algorithm.getCurrentParameters();
      expect(electionTimeout[0]).toBeGreaterThanOrEqual(150);
      expect(electionTimeout[0]).toBeLessThan(electionTimeout[1]);
      expect(heartbeatInterval).toBeLessThan(electionTimeout[0]);
      expect(
        algorithm.getCurrentParameters().electionTimeout[1],
      ).toBeLessThanOrEqual(2000);
    },
  );

  it("rejects inverted adaptive bounds without replacing the algorithm", async () => {
    const service = module.get(AdaptiveConsensusService);
    const previous = service.getAdaptiveAlgorithm("audit-node");
    await expect(
      service.updateConfiguration({
        minElectionTimeout: 500,
        maxElectionTimeout: 100,
      }),
    ).rejects.toThrow(RangeError);
    expect(service.getAdaptiveAlgorithm("audit-node")).toBe(previous);
  });

  it("applies adaptive parameters to the actual Raft node", async () => {
    const { algorithm } = await adaptToSlowNetwork();
    const parameters = algorithm.getCurrentParameters();
    const node = raft.getNode()!;
    expect(node.getConfiguration()).toMatchObject({
      electionTimeout: parameters.electionTimeout,
      heartbeatInterval: parameters.heartbeatInterval,
      network: {
        batchSize: parameters.batchSize,
        replicationTimeout: parameters.replicationTimeout,
      },
    });
    expect(() =>
      node.applyAdaptiveParameters({ ...parameters, batchSize: 0 }),
    ).toThrow();
    expect(node.getConfiguration().network.batchSize).toBe(
      parameters.batchSize,
    );
  });

  it("restores node parameters when importing adaptive configuration", async () => {
    const { service } = await adaptToSlowNetwork();
    const parameters = {
      electionTimeout: [800, 1600] as [number, number],
      heartbeatInterval: 100,
      batchSize: 10,
      replicationTimeout: 900,
    };
    await service.importConfiguration({
      serviceConfig: {},
      nodeConfigurations: { "audit-node": parameters },
    });
    expect(service.getCurrentParameters("audit-node")).toEqual(parameters);
    expect(raft.getNode()!.getConfiguration().electionTimeout).toEqual([
      800, 1600,
    ]);
    const backup = service.exportConfiguration();
    await expect(
      service.importConfiguration({
        serviceConfig: { learningRate: 0.75 },
        nodeConfigurations: {
          "audit-node": { ...parameters, replicationTimeout: -1 },
        },
      }),
    ).rejects.toThrow();
    expect(service.getConfiguration()).toEqual(backup.serviceConfig);
    expect(service.getCurrentParameters("audit-node")).toEqual(parameters);
    parameters.electionTimeout[0] = 999;
    expect(service.getCurrentParameters("audit-node")!.electionTimeout[0]).toBe(
      800,
    );
  });

  it("does not label a stopped cluster healthy", async () => {
    await raft.getNode()!.stop();
    expect(
      (await module.get(MonitoringService).getClusterHealth()).healthy,
    ).toBe(false);
  });
});
