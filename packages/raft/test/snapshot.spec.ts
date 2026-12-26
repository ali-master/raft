import type { RaftNode } from "../src/core/raft-node";
import { clearRedisData } from "./shared/test-setup";
import { vi, it, expect, describe, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { RaftEngine } from "../src/raft-engine";
import { MockStateMachine } from "./shared/mocks/state-machine.mock";
import type {
  RaftConfiguration,
  PersistenceConfig,
  NetworkConfig,
} from "../src/types";
import { RaftState, LogLevel } from "../src/constants";
import { createTempDataDir, cleanupDataDir } from "./shared/utils/temp-dir";
import type { RaftNetwork } from "../src/network/raft-network";
import { createTestConfig } from "./shared/config/test-config";

// Helper function to delay execution
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Snapshot Functionality", () => {
  const nodes: RaftNode[] = [];
  let dataDir: string;
  let leaderDataDir: string;
  let followerDataDir: string;

  const baseConfig: Partial<RaftConfiguration> = {
    electionTimeout: [150, 300],
    heartbeatInterval: 50,
    logging: { level: LogLevel.ERROR }, // Keep logs quiet for tests
    persistence: {
      enableSnapshots: true,
      snapshotInterval: 1000,
      dataDir: "/tmp/test",
      walEnabled: false, // For simplicity in these tests, focus on snapshot files
      walSizeLimit: 1024 * 1024,
    } as PersistenceConfig,
  };

  beforeEach(async () => {
    await clearRedisData();
    // Default dataDir for single node tests
    dataDir = await createTempDataDir();
  });

  afterEach(async () => {
    await Promise.all(nodes.splice(0).map((node) => node.stop()));
    await cleanupDataDir(dataDir);
    if (leaderDataDir) await cleanupDataDir(leaderDataDir);
    if (followerDataDir) await cleanupDataDir(followerDataDir);
    leaderDataDir = "";
    followerDataDir = "";
    vi.restoreAllMocks(); // Clears spies and mocks
  });

  it("Test Case 1: Snapshot Creation and Loading (Single Node)", async () => {
    const snapshotThreshold = 5;
    const totalEntries = 10;
    const snapshotDataContent = "snapshot_for_case_1";

    const config = createTestConfig("single-node", {
      ...baseConfig,
      clusterId: "test-cluster-1",
      httpHost: "localhost",
      httpPort: 8001,
      snapshotThreshold,
      persistence: {
        ...baseConfig.persistence,
        dataDir,
      } as PersistenceConfig,
    });

    const mockStateMachine1 = new MockStateMachine();
    mockStateMachine1.setSnapshotDataToReturn(Buffer.from(snapshotDataContent));

    const engine1 = new RaftEngine();
    const node1 = await engine1.createNode(config, mockStateMachine1);

    nodes.push(node1);
    // Action & Assertions - Part 1: Create snapshot
    await node1.start();
    // For single node, it should become leader quickly
    await vi.waitFor(() => expect(node1.getState()).toBe(RaftState.LEADER), {
      timeout: 6000,
    });

    const getSnapshotDataSpy = vi.spyOn(mockStateMachine1, "getSnapshotData");

    for (let i = 0; i < totalEntries; i++) {
      await node1.appendLog({ command: `entry-${i}` });
      if (i === snapshotThreshold - 1) {
        // Snapshot should be triggered after this entry
        await delay(100); // Give time for snapshot creation
        expect(getSnapshotDataSpy).toHaveBeenCalled();

        const files = await fs.readdir(dataDir);
        const snapshotFile = files.find((f) =>
          f.match(/^snapshot-\d+-\d+\.snap$/),
        );
        expect(snapshotFile).toBeDefined();

        //@ts-ignore access private member for test
        const meta = node1.latestSnapshotMeta;
        expect(meta).not.toBeNull();
        expect(meta?.filePath).toEqual(path.join(dataDir, snapshotFile!));
        expect(meta?.lastIncludedIndex).toEqual(node1.getLastApplied());

        // Log's first index is lastIncludedIndex + 1
        expect(node1.getLog().getFirstIndex()).toEqual(
          meta!.lastIncludedIndex + 1,
        );
      }
    }

    const finalFirstIndex = node1.getLog().getFirstIndex();
    const finalCommitIndex = node1.getCommitIndex();
    await node1.stop();

    // Action & Assertions - Part 2: Load snapshot
    const mockStateMachine2 = new MockStateMachine();
    const engine2 = new RaftEngine();
    const node2 = await engine2.createNode(config, mockStateMachine2);

    nodes.push(node2);
    const applySnapshotSpy = vi.spyOn(mockStateMachine2, "applySnapshot");

    await node2.start();
    await delay(config.electionTimeout[1] + 50); // Allow time to load snapshot and potentially become leader

    expect(applySnapshotSpy).toHaveBeenCalledOnce();
    expect(mockStateMachine2.snapshotApplied).toBe(true);
    expect(mockStateMachine2.appliedSnapshotData?.toString()).toEqual(
      snapshotDataContent,
    );

    //@ts-ignore
    const loadedMeta = node2.latestSnapshotMeta;
    expect(loadedMeta).not.toBeNull();
    expect(loadedMeta?.lastIncludedIndex).toEqual(finalFirstIndex - 1);

    expect(node2.getCommitIndex()).toEqual(finalCommitIndex);
    expect(node2.getLastApplied()).toEqual(finalCommitIndex);
    expect(node2.getLog().getFirstIndex()).toEqual(finalFirstIndex); // lastIncludedIndex + 1

    await node2.stop();
  }, 15000);

  it("Test Case 2: Leader Sends Snapshot to Follower", async () => {
    leaderDataDir = await createTempDataDir();
    followerDataDir = await createTempDataDir();
    const snapshotThreshold = 3;
    const leaderPort = 8002;
    const followerPort = 8003;

    const leaderConfig = createTestConfig("leader", {
      ...baseConfig,
      clusterId: "test-cluster-2",
      httpHost: "localhost",
      httpPort: leaderPort,
      snapshotThreshold,
      persistence: {
        ...baseConfig.persistence,
        dataDir: leaderDataDir,
      } as PersistenceConfig,
      network: { ...baseConfig.network, requestTimeout: 500 } as NetworkConfig, // Faster timeout for test
    });

    const followerConfig = createTestConfig("follower", {
      ...baseConfig,
      clusterId: "test-cluster-2",
      httpHost: "localhost",
      httpPort: followerPort,
      snapshotThreshold: 100, // Follower doesn't create snapshot in this test
      persistence: {
        ...baseConfig.persistence,
        dataDir: followerDataDir,
      } as PersistenceConfig,
      peers: ["leader", "follower"],
      network: { ...baseConfig.network, requestTimeout: 500 } as NetworkConfig,
    });

    const leaderSM = new MockStateMachine();
    leaderSM.setSnapshotDataToReturn(Buffer.from("leader_snapshot_data"));
    const followerSM = new MockStateMachine();

    const engine = new RaftEngine();
    const leaderNode = await engine.createNode(leaderConfig, leaderSM);
    const followerNode = await engine.createNode(followerConfig, followerSM);

    nodes.push(leaderNode, followerNode);
    // Spy on network call
    // We need to spy on the RaftNetwork instance of the leader
    //@ts-ignore access private member for test
    const leaderNetwork = leaderNode.network as RaftNetwork;
    const sendInstallSnapshotSpy = vi.spyOn(
      leaderNetwork,
      "sendInstallSnapshot",
    );
    const followerApplySnapshotSpy = vi.spyOn(followerSM, "applySnapshot");

    await leaderNode.start();
    await vi.waitFor(
      () => expect(leaderNode.getState()).toBe(RaftState.LEADER),
      { timeout: 6000 },
    );

    // Leader appends entries to trigger snapshot
    for (let i = 0; i < snapshotThreshold + 2; i++) {
      await leaderNode.appendLog({ command: `leader-entry-${i}` });
    }
    await delay(200); // Time for snapshot creation on leader

    //@ts-ignore
    expect(leaderNode.latestSnapshotMeta).not.toBeNull();
    const leaderSnapshotMeta = (leaderNode as any).latestSnapshotMeta;
    const snapshotConfiguration = leaderNode.getActiveConfiguration();
    const leaderSnapshotIndex = leaderSnapshotMeta?.lastIncludedIndex;

    await followerNode.start();
    await vi.waitFor(
      () => expect(leaderNode.getPeerInfo("follower")).toBeDefined(),
      { timeout: 6000 },
    );
    await leaderNode.changeClusterConfiguration(["leader", "follower"]);
    // Trigger replication - a heartbeat or another append should do.
    // Sending another entry will ensure replication attempt.
    await leaderNode.appendLog({ command: "trigger-replication" });
    await vi.waitFor(
      () => expect(followerApplySnapshotSpy).toHaveBeenCalled(),
      { timeout: 6000 },
    );

    expect(sendInstallSnapshotSpy).toHaveBeenCalledWith(
      followerConfig.nodeId,
      expect.anything(),
    );

    const requestSent = sendInstallSnapshotSpy.mock.calls[0][1];
    expect(requestSent.configuration).toEqual(snapshotConfiguration);
    expect(requestSent.lastIncludedIndex).toBeGreaterThanOrEqual(
      leaderSnapshotIndex,
    );

    expect(followerApplySnapshotSpy).toHaveBeenCalled();
    expect(followerSM.snapshotApplied).toBe(true);
    expect(followerSM.appliedSnapshotData?.toString()).toEqual(
      "leader_snapshot_data",
    );

    const followerFiles = await fs.readdir(followerDataDir);
    const followerSnapshotFile = followerFiles.find((f) =>
      f.match(/^snapshot-\d+-\d+\.snap$/),
    );
    expect(followerSnapshotFile).toBeDefined();

    //@ts-ignore
    const followerMeta = followerNode.latestSnapshotMeta;
    expect(followerMeta).not.toBeNull();
    expect(followerMeta?.lastIncludedIndex).toBeGreaterThanOrEqual(
      leaderSnapshotIndex,
    );

    expect(followerNode.getCommitIndex()).toBeGreaterThanOrEqual(
      leaderSnapshotIndex,
    );
    expect(followerNode.getLastApplied()).toBeGreaterThanOrEqual(
      leaderSnapshotIndex,
    );
    expect(followerNode.getLog().getFirstIndex()).toEqual(
      followerMeta!.lastIncludedIndex + 1,
    );

    await leaderNode.stop();
    await followerNode.stop();
  }, 15000);
});
