import {
  writeFile,
  rm,
  readFile,
  readdir,
  mkdtemp,
  appendFile,
} from "node:fs/promises";
import {
  recoverAt,
  RaftNode,
  RaftEventType,
  RaftCommandType,
  inspectArchive,
  AtRestKeys,
} from "../../src";
import { randomBytes, createHash } from "node:crypto";
import { vi, it, expect, describe, afterEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StateMachine, RaftConfiguration, LogEntry } from "../../src";
import { WALRecovery, WALEngine } from "../../src/persistence";
import { calculateChecksum } from "../../src/utils";
import { createTestConfig } from "../shared/test-utils";
import { getGlobalRedisContext } from "../shared/test-setup";

class State implements StateMachine<number> {
  values: number[] = [];
  async apply(value: number) {
    this.values.push(value);
  }
  async getSnapshotData() {
    return Buffer.from(JSON.stringify(this.values));
  }
  async applySnapshot(data: Buffer) {
    this.values = JSON.parse(data.toString());
  }
}

function entry(index: number, term: number, value: number): LogEntry<number> {
  return {
    index,
    term,
    commandType: RaftCommandType.APPLICATION,
    commandPayload: value,
    timestamp: new Date(),
    checksum: calculateChecksum(value),
  };
}

describe("Raft specification and durable state", () => {
  const nodes: RaftNode<number>[] = [];
  const directories: string[] = [];
  const wals: WALEngine[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(nodes.splice(0).map((node) => node.stop()));
    await Promise.all(wals.splice(0).map((wal) => wal.close()));
    await Promise.all(
      directories
        .splice(0)
        .map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function createNode(
    config?: RaftConfiguration,
    encryption?: AtRestKeys,
  ) {
    if (!config) {
      const dir = await mkdtemp(join(tmpdir(), "raft-spec-"));
      directories.push(dir);
      const nodeId = dir.split("/").pop()!;
      config = createTestConfig({
        nodeId,
        clusterId: nodeId,
        peers: [nodeId],
        electionTimeout: [10000, 20000],
      });
      config.redis = { ...config.redis, keyPrefix: `${nodeId}:`, ttl: 1 };
      config.persistence = {
        ...config.persistence,
        dataDir: dir,
        snapshotInterval: 60000,
        ...(encryption && { encryption, snapshotBlockBytes: 3 }),
      };
    }
    const state = new State();
    const node = new RaftNode<number>(config, state);
    nodes.push(node);
    await node.start();
    return { node, state, config };
  }

  it("enforces admission before changing terms or adding voters and learners", async () => {
    const { node, config } = await createNode();
    await node.stop();
    config.admittedNodes = [config.nodeId];
    const { node: protectedNode } = await createNode(config);
    await protectedNode.forceElection();
    const before = protectedNode.getCurrentTerm();
    const request = {
      candidateId: "unknown",
      term: before + 1,
      lastLogTerm: 0,
      lastLogIndex: 0,
    };
    await expect(protectedNode.handleVoteRequest(request)).rejects.toThrow(
      "admitted",
    );
    await expect(protectedNode.handlePreVoteRequest(request)).rejects.toThrow(
      "admitted",
    );
    await expect(
      protectedNode.handleTimeoutNowRequest({
        leaderId: "unknown",
        term: before + 1,
      }),
    ).rejects.toThrow("admitted");
    await expect(
      protectedNode.handleAppendEntries({
        leaderId: "unknown",
        term: before + 1,
        entries: [],
        prevLogIndex: 0,
        prevLogTerm: 0,
        leaderCommit: 0,
      }),
    ).rejects.toThrow("admitted");
    await expect(
      protectedNode.handleInstallSnapshot({
        leaderId: "unknown",
        term: before + 1,
        offset: 0,
        done: true,
        data: Buffer.from("[]"),
        lastIncludedIndex: 2,
        lastIncludedTerm: before,
      }),
    ).rejects.toThrow("admitted");
    await expect(protectedNode.addLearner("unknown")).rejects.toThrow(
      "admitted",
    );
    await expect(
      protectedNode.changeClusterConfiguration(["unknown"]),
    ).rejects.toThrow("admitted");
    expect(protectedNode.getCurrentTerm()).toBe(before);
    expect(protectedNode.getPeers()).toEqual([config.nodeId]);
    expect(
      () => new RaftNode({ ...config, admittedNodes: [] }, new State()),
    ).toThrow("admitted");
  });

  it("does not expire persistent term, vote or log entries", async () => {
    const { node, config } = await createNode();
    await node.forceElection();
    await node.appendLog(4);
    const { redis } = getGlobalRedisContext();
    const prefix = `${config.redis.keyPrefix}${config.nodeId}`;
    expect(await redis.ttl(`${prefix}:state`)).toBe(-1);
    expect(await redis.ttl(`${prefix}:log:${node.getCommitIndex()}`)).toBe(-1);
  });

  it("recovers term, vote and committed data from WAL when Redis state is lost", async () => {
    const { node, config } = await createNode();
    await node.forceElection();
    await node.appendLog(4);
    const vote = {
      term: 7,
      candidateId: "candidate-a",
      lastLogIndex: node.getLog().getLastIndex(),
      lastLogTerm: node.getLog().getLastTerm(),
    };
    expect((await node.handleVoteRequest(vote)).voteGranted).toBe(true);
    await node.stop();
    const { redis } = getGlobalRedisContext();
    const keys = await redis.keys(
      `${config.redis.keyPrefix}${config.nodeId}:*`,
    );
    if (keys.length) await redis.del(...keys);
    const restored = await createNode(config);
    expect(restored.node.getCurrentTerm()).toBe(7);
    expect(restored.node.getCommitIndex()).toBe(node.getCommitIndex());
    expect(restored.state.values).toEqual([4]);
    expect(
      (
        await restored.node.handleVoteRequest({
          ...vote,
          candidateId: "candidate-b",
        })
      ).voteGranted,
    ).toBe(false);
  });

  it.each(["invalid-json", "", "{}", '{"currentTerm":-1}'])(
    "rejects corrupt persisted state %j",
    async (data) => {
      const { node, config } = await createNode();
      await node.stop();
      await getGlobalRedisContext().redis.set(
        `${config.redis.keyPrefix}${config.nodeId}:state`,
        data,
      );
      const replacement = new RaftNode(config, new State());
      nodes.push(replacement);
      await expect(replacement.start()).rejects.toThrow();
    },
  );

  it("refuses to start without the snapshot covering a compacted prefix", async () => {
    const { node, config } = await createNode();
    await node.forceElection();
    await node.appendLog(1);
    await node.createSnapshot();
    await node.stop();
    await rm(
      join(
        config.persistence.dataDir,
        `snapshot-${node.getCurrentTerm()}-${node.getLastApplied()}.snap`,
      ),
    );
    await expect(createNode(config)).rejects.toThrow(
      "Incomplete committed history",
    );
  });

  it.each([2, 100])(
    "refuses to rewind a commit watermark of %i beyond the log",
    async (commitIndex) => {
      const { node, config } = await createNode();
      await node.forceElection();
      await node.stop();
      const { redis } = getGlobalRedisContext();
      const key = `${config.redis.keyPrefix}${config.nodeId}:state`;
      const state = JSON.parse((await redis.get(key))!);
      await redis.set(key, JSON.stringify({ ...state, commitIndex }));
      await expect(createNode(config)).rejects.toThrow(
        "Incomplete committed history",
      );
    },
  );

  it("hints the first index of a conflicting term and the end of a short log", async () => {
    const { node } = await createNode();
    const probe = {
      term: 4,
      leaderId: "l",
      prevLogIndex: 0,
      prevLogTerm: 0,
      leaderCommit: 0,
      entries: [],
    };
    await node.handleAppendEntries({
      ...probe,
      entries: [entry(1, 1, 1), entry(2, 2, 2), entry(3, 2, 3)],
    });
    expect(
      await node.handleAppendEntries({
        ...probe,
        prevLogIndex: 3,
        prevLogTerm: 3,
      }),
    ).toMatchObject({ success: false, conflictIndex: 2, conflictTerm: 2 });
    expect(
      await node.handleAppendEntries({
        ...probe,
        prevLogIndex: 12,
        prevLogTerm: 3,
      }),
    ).toMatchObject({ success: false, conflictIndex: 4 });
    expect(node.getLog().getLastIndex()).toBe(3);
  });

  it("enforces backpressure before log allocation until application completes", async () => {
    const { node, config, state } = await createNode();
    await node.forceElection();
    config.network.maxPendingEntries = 0;
    expect(() => new RaftNode(config, new State())).toThrow(
      "replication limit",
    );
    config.network.maxPendingEntries = 1;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const apply = vi.spyOn(state, "apply").mockImplementationOnce(async (n) => {
      await gate;
      state.values.push(n);
    });
    const pending = node.appendLog(1);
    try {
      await vi.waitFor(() => expect(apply).toHaveBeenCalled());
      const before = node.getLog().getLastIndex();
      await expect(node.appendLog(2)).rejects.toThrow("backlog");
      expect(node.getLog().getLastIndex()).toBe(before);
    } finally {
      release();
      await pending;
    }
    await node.appendLog(3);
    expect(state.values).toEqual([1, 3]);
  });

  it("biases election timing by priority within the configured bounds", async () => {
    const { node, config } = await createNode();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    expect(node.getRandomElectionTimeout()).toBe(15000);
    config.electionPriority = 1;
    expect(node.getRandomElectionTimeout()).toBe(12500);
    random.mockReturnValue(0);
    expect(node.getRandomElectionTimeout()).toBe(10000);
    random.mockReturnValue(1 - Number.EPSILON);
    expect(node.getRandomElectionTimeout()).toBe(20000);
    random.mockRestore();
    for (const electionPriority of [-1, 1.1, NaN])
      expect(
        () => new RaftNode({ ...config, electionPriority }, new State()),
      ).toThrow("priority");
  });

  it("uses explicit read consistency and expires cached quorum confirmation", async () => {
    const { node, state } = await createNode();
    const view = () => state.values.slice();
    await expect(node.read(view)).rejects.toThrow("leader");
    expect(await node.read(view, { mode: "local" })).toEqual([]);
    await node.forceElection();
    await node.appendLog(9);
    const barrier = vi.spyOn(node, "readIndex");
    const bounded = { mode: "bounded-stale", maxAgeMs: 1000 } as const;
    expect(await node.read(view)).toEqual([9]);
    expect(await node.read(view, bounded)).toEqual([9]);
    expect(barrier).toHaveBeenCalledTimes(1);
    expect(await node.read(view, { ...bounded, maxAgeMs: 0 })).toEqual([9]);
    expect(barrier).toHaveBeenCalledTimes(2);
    await expect(node.read(view, { ...bounded, maxAgeMs: -1 })).rejects.toThrow(
      "age",
    );
    await node.handleVoteRequest({
      term: node.getCurrentTerm() + 1,
      candidateId: "other",
      lastLogIndex: 0,
      lastLogTerm: 0,
    });
    await expect(node.read(view, bounded)).rejects.toThrow("leader");
    await node.stop();
    await expect(node.read(view, { mode: "local" })).rejects.toThrow("stopped");
  });

  it("bounds the replication pipeline and ignores out-of-order regressions", async () => {
    const { node, config } = await createNode();
    await node.forceElection();
    for (let i = 1; i <= 5; i++) await node.appendLog(i);
    config.network.pipelineDepth = 3;
    expect(() => new RaftNode(config, new State())).toThrow("batch size");
    config.network.batchSize = 2;
    node.nextIndex.set("peer", 1);
    const replies: Array<(ok: boolean) => void> = [];
    const send = vi.spyOn(node.network, "sendAppendEntries").mockImplementation(
      (_, request) =>
        new Promise((resolve) => {
          replies.push((success) =>
            resolve({
              term: request.term,
              success,
              lastLogIndex: request.prevLogIndex + request.entries.length,
            }),
          );
        }),
    );
    const done = node.replicateLogToPeer("peer");
    expect(
      send.mock.calls.map(([, r]) => r.entries.map((e) => e.index)),
    ).toEqual([
      [1, 2],
      [3, 4],
      [5, 6],
    ]);
    replies[2]!(true);
    replies[1]!(true);
    replies[0]!(false);
    await done;
    expect(node.nextIndex.get("peer")).toBe(7);
    expect(node.matchIndex.get("peer")).toBe(6);
  });

  it("blocks voting for the lease promise and renews the guard on restart", async () => {
    const initial = await createNode();
    await expect(initial.node.read(() => 1, { mode: "lease" })).rejects.toThrow(
      "disabled",
    );
    await initial.node.stop();
    initial.config.leaderLeaseMs = 5000;
    expect(() => new RaftNode(initial.config, new State())).toThrow("half");
    initial.config.leaderLeaseMs = 500;
    const { node, config } = await createNode(initial.config);
    const probe = {
      term: 2,
      leaderId: "leader",
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [],
      leaderCommit: 0,
      leaseMs: 500,
    };
    expect((await node.handleAppendEntries(probe)).leaseGranted).toBe(true);
    const vote = {
      term: 3,
      candidateId: "other",
      lastLogIndex: 0,
      lastLogTerm: 0,
    };
    expect((await node.handleVoteRequest(vote)).voteGranted).toBe(false);
    await node.stop();
    const restarted = await createNode(config);
    expect(
      (await restarted.node.handleVoteRequest({ ...vote, term: 4 }))
        .voteGranted,
    ).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1020));
    expect(
      (await restarted.node.handleVoteRequest({ ...vote, term: 5 }))
        .voteGranted,
    ).toBe(true);
  });

  it("reuses unchanged snapshot blocks and rejects damaged incremental data", async () => {
    const { node, config } = await createNode();
    config.persistence.snapshotBlockBytes = 3;
    await node.forceElection();
    await node.appendLog(1234);
    await node.createSnapshot();
    const dir = join(config.persistence.dataDir, "snapshot-blocks");
    const before = await readdir(dir);
    expect(before).toHaveLength(2);
    await node.appendLog(5);
    await node.createSnapshot();
    const after = await readdir(dir);
    expect(after).toHaveLength(4);
    await node.stop();
    delete config.persistence.snapshotBlockBytes;
    const restored = await createNode(config);
    expect(restored.state.values).toEqual([1234, 5]);
    await restored.node.stop();
    for (const id of after) await writeFile(join(dir, id), "x");
    await expect(createNode(config)).rejects.toThrow("block checksum");
  });

  it("reports leadership loss exactly once per term on demotion and stop", async () => {
    const { node } = await createNode();
    const seen: unknown[] = [];
    node.on("raftEvent", (event) => {
      if (event.type === RaftEventType.LEADERSHIP_LOST) seen.push(event.data);
    });
    await node.forceElection();
    const term = node.getCurrentTerm();
    for (const delta of [1, 2])
      await node.handleVoteRequest({
        term: term + delta,
        candidateId: "peer",
        lastLogIndex: 0,
        lastLogTerm: 0,
      });
    expect(seen).toEqual([{ term, reason: "demotion" }]);
    await node.forceElection();
    const second = node.getCurrentTerm();
    await node.stop();
    expect(seen).toEqual([
      { term, reason: "demotion" },
      { term: second, reason: "stop" },
    ]);
  });

  it("replays a recovery archive through a selected applied index without changing the source", async () => {
    const { node, state } = await createNode();
    await node.forceElection();
    await node.appendLog(1);
    const original = await node.exportArchive();
    const empty = new State();
    await recoverAt(original, empty, 1);
    expect(empty.values).toEqual([]);
    await node.createSnapshot();
    const base = node.getLastApplied();
    await node.appendLog(2);
    await node.appendLog(3);
    const archive = await node.exportArchive();
    expect(inspectArchive(archive).baseIndex).toBe(base);
    const target = new State();
    await recoverAt(archive, target, base + 1);
    expect(target.values).toEqual([1, 2]);
    for (const i of [base - 1, base + 3])
      await expect(recoverAt(archive, target, i)).rejects.toThrow("outside");
    await expect(
      recoverAt(Buffer.concat([archive, Buffer.from("x")]), target),
    ).rejects.toThrow("checksum");
    expect(target.values).toEqual([1, 2]);
    expect(state.values).toEqual([1, 2, 3]);
  });

  it("reports snapshot persistence or state-machine failures to its caller", async () => {
    const { node, state } = await createNode();
    await node.forceElection();
    await node.appendLog(1);
    vi.spyOn(state, "getSnapshotData").mockRejectedValue(
      new Error("snapshot unavailable"),
    );
    await expect(node.createSnapshot()).rejects.toThrow("snapshot unavailable");
    vi.mocked(state.getSnapshotData).mockRestore();
    await expect(node.createSnapshot()).resolves.toBeUndefined();
  });

  it("keeps a committed write successful when automatic snapshotting fails", async () => {
    const { node, state, config } = await createNode();
    config.snapshotThreshold = 1;
    await node.forceElection();
    const snapshot = vi
      .spyOn(state, "getSnapshotData")
      .mockRejectedValue(new Error("snapshot unavailable"));
    await expect(node.appendLog(9)).resolves.toBe(true);
    expect(snapshot).toHaveBeenCalled();
    expect(state.values).toEqual([9]);
  });

  it("rejects an old AppendEntries resumed after a newer term has committed", async () => {
    const { node, state } = await createNode();
    const discovery = (node as any).peerDiscovery;
    const update = discovery.updatePeerState.bind(discovery);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let waiting = false;
    vi.spyOn(discovery, "updatePeerState").mockImplementationOnce(
      async (...args: unknown[]) => {
        await update(...args);
        waiting = true;
        await gate;
      },
    );
    const stale = node.handleAppendEntries({
      term: 2,
      leaderId: "old",
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [entry(1, 2, 2)],
      leaderCommit: 1,
    });
    try {
      await vi.waitFor(() => expect(waiting).toBe(true));
      await node.handleAppendEntries({
        term: 3,
        leaderId: "new",
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [entry(1, 3, 3)],
        leaderCommit: 1,
      });
    } finally {
      release();
    }
    expect((await stale).success).toBe(false);
    expect(node.getLog().getEntry(1)?.commandPayload).toBe(3);
    expect(state.values).toEqual([3]);
  });

  it("rejects a conflicting overwrite of the committed prefix even in a higher term", async () => {
    const { node, state } = await createNode();
    const append = (term: number) =>
      node.handleAppendEntries({
        term,
        leaderId: "leader",
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [entry(1, term, term)],
        leaderCommit: 1,
      });
    expect((await append(2)).success).toBe(true);
    expect((await append(3)).success).toBe(false);
    expect(node.getLog().getEntry(1)?.term).toBe(2);
    expect(state.values).toEqual([2]);
  });

  it("serializes concurrent membership changes before appending joint configurations", async () => {
    const { node } = await createNode();
    await node.forceElection();
    const results = await Promise.allSettled([
      node.changeClusterConfiguration([node.getNodeId()]),
      node.changeClusterConfiguration([node.getNodeId()]),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    const configurations = node
      .getLog()
      .getEntries(1)
      .filter((log) => log.commandType === RaftCommandType.CHANGE_CONFIG);
    expect(
      configurations.filter(
        (log) => (log.commandPayload as { oldPeers?: string[] }).oldPeers,
      ),
    ).toHaveLength(1);
    await expect(
      node.changeClusterConfiguration([node.getNodeId()]),
    ).resolves.toBeUndefined();
  });

  it.each([
    { boundaryTerm: 2, expectedLastIndex: 1 },
    { boundaryTerm: 1, expectedLastIndex: 2 },
  ])(
    "restores the correct WAL suffix after installing a snapshot with term $boundaryTerm",
    async ({ boundaryTerm, expectedLastIndex }) => {
      const { node, config } = await createNode();
      await node.handleAppendEntries({
        term: 1,
        leaderId: "old",
        prevLogIndex: 0,
        prevLogTerm: 0,
        entries: [entry(1, 1, 1), entry(2, 1, 2)],
        leaderCommit: 0,
      });
      await node.handleInstallSnapshot({
        term: 2,
        leaderId: "new",
        lastIncludedIndex: 1,
        lastIncludedTerm: boundaryTerm,
        offset: 0,
        data: Buffer.from("[5]"),
        done: true,
      });
      expect(node.getLog().getLastIndex()).toBe(expectedLastIndex);
      await node.stop();
      const restored = await createNode(config);
      expect(restored.node.getLog().getLastIndex()).toBe(expectedLastIndex);
      expect(restored.state.values).toEqual([5]);
    },
  );

  it("rejects a snapshot transfer checksum mismatch before application", async () => {
    const { node, state } = await createNode();
    const request = {
      term: 2,
      leaderId: "leader",
      lastIncludedIndex: 3,
      lastIncludedTerm: 1,
      offset: 0,
      data: Buffer.from("[1]"),
      done: true,
      checksum: "0".repeat(64),
    };
    await expect(node.handleInstallSnapshot(request)).rejects.toThrow(
      "checksum mismatch",
    );
    expect(state.values).toEqual([]);
    expect(node.getCommitIndex()).toBe(0);
    expect(node.getLog().getFirstIndex()).toBe(1);
  });

  it.each([false, true])(
    "resumes a verified snapshot transfer after receiver restart (encrypted %s)",
    async (encrypted) => {
      const keys = encrypted
        ? new AtRestKeys("snap", { snap: randomBytes(32) })
        : undefined;
      const { node, config } = await createNode(undefined, keys);
      const checksum = createHash("sha256")
        .update(JSON.stringify([3, 1, null]))
        .update("[2,4,8]")
        .digest("hex");
      const first = {
        term: 2,
        leaderId: "leader",
        lastIncludedIndex: 3,
        lastIncludedTerm: 1,
        offset: 0,
        data: Buffer.from("[2,"),
        done: false,
        checksum,
      };
      await node.handleInstallSnapshot(first);
      await node.handleInstallSnapshot({
        ...first,
        offset: 3,
        data: Buffer.from("4,"),
      });
      if (encrypted)
        for (const name of ["install.part", "install.part.offset"])
          expect(
            await readFile(join(config.persistence.dataDir, name), "utf8"),
          ).toMatch(/^enc1:snap:/);
      await node.stop();
      const restored = await createNode(config);
      expect(
        (await restored.node.handleInstallSnapshot(first)).nextOffset,
      ).toBe(5);
      expect(restored.state.values).toEqual([]);
      await restored.node.handleInstallSnapshot({
        ...first,
        offset: 5,
        data: Buffer.from("8]"),
        done: true,
      });
      expect(restored.state.values).toEqual([2, 4, 8]);
      if (encrypted) {
        const dir = config.persistence.dataDir;
        const blocks = join(dir, "snapshot-blocks");
        expect(await readFile(join(dir, "snapshot-1-3.snap"), "utf8")).toMatch(
          /^enc1:snap:/,
        );
        for (const file of await readdir(blocks))
          expect(await readFile(join(blocks, file), "utf8")).toMatch(
            /^enc1:snap:/,
          );
        await restored.node.stop();
        const reopened = await createNode(config);
        expect(reopened.state.values).toEqual([2, 4, 8]);
      }
    },
  );

  it("assembles ordered snapshot chunks only for one boundary and leader", async () => {
    const { node, state, config } = await createNode();
    const first = {
      term: 2,
      leaderId: "leader",
      lastIncludedIndex: 3,
      lastIncludedTerm: 1,
      offset: 0,
      data: Buffer.from("[2,"),
      done: false,
    };
    const last = { ...first, offset: 3, data: Buffer.from("8]"), done: true };
    await expect(node.handleInstallSnapshot(last)).rejects.toThrow("offset");
    expect((await node.handleInstallSnapshot(first)).nextOffset).toBe(3);
    expect(state.values).toEqual([]);
    expect(node.getCommitIndex()).toBe(0);
    for (const invalid of [
      { offset: 2 },
      { offset: 4 },
      { leaderId: "other" },
      { lastIncludedIndex: 4 },
    ]) {
      await expect(
        node.handleInstallSnapshot({ ...last, ...invalid }),
      ).rejects.toThrow("offset or identity");
    }
    await node.handleInstallSnapshot(last);
    expect(state.values).toEqual([2, 8]);
    expect(node.getCommitIndex()).toBe(3);
    await node.stop();
    expect((await createNode(config)).state.values).toEqual([2, 8]);
  });

  it("restores snapshot voters after losing Redis and refuses damaged files", async () => {
    const { node, config } = await createNode();
    const configuration = {
      oldPeers: [node.getNodeId(), "a"],
      newPeers: [node.getNodeId(), "b"],
    };
    const request = {
      term: 4,
      leaderId: "a",
      lastIncludedIndex: 3,
      lastIncludedTerm: 3,
      offset: 0,
      data: Buffer.from("[42]"),
      done: true,
    };
    await expect(
      node.handleInstallSnapshot({
        ...request,
        configuration: { newPeers: [] },
      }),
    ).rejects.toThrow("membership");
    await node.handleInstallSnapshot({ ...request, configuration });
    expect(node.getActiveConfiguration()).toEqual(configuration);
    await node.stop();
    const { redis } = getGlobalRedisContext();
    await redis.del(`${config.redis.keyPrefix}${config.nodeId}:state`);
    const restored = await createNode(config);
    expect(restored.node.getActiveConfiguration()).toEqual(configuration);
    expect(restored.state.values).toEqual([42]);
    await restored.node.stop();
    await appendFile(
      join(config.persistence.dataDir, "snapshot-3-3.snap"),
      " ",
    );
    await expect(createNode(config)).rejects.toThrow(/snapshot|checksum/i);
  });

  it.each([0, 1])(
    "finishes an interrupted joint transition exactly once after election (commit %i)",
    async (leaderCommit) => {
      const { node, config } = await createNode();
      const voters = [node.getNodeId()];
      const joint = { oldPeers: voters, newPeers: voters };
      await node.handleAppendEntries({
        term: 1,
        leaderId: node.getNodeId(),
        prevLogIndex: 0,
        prevLogTerm: 0,
        leaderCommit,
        entries: [
          {
            ...entry(1, 1, 0),
            commandType: RaftCommandType.CHANGE_CONFIG,
            commandPayload: joint,
            checksum: calculateChecksum(joint),
          },
        ],
      });
      await node.stop();
      const { node: next } = await createNode(config);
      expect(next.getActiveConfiguration()).toEqual(joint);
      await next.forceElection();
      expect(next.getActiveConfiguration()).toEqual({ newPeers: voters });
      expect(next.getLog().getEntry(2)?.commandType).toBe(
        RaftCommandType.NO_OP,
      );
      expect(next.getLog().getEntry(3)?.commandType).toBe(
        RaftCommandType.CHANGE_CONFIG,
      );
      expect(next.getLastApplied()).toBe(3);
      expect(next.getLog().getLastIndex()).toBe(3);
    },
  );

  it("uses the latest received membership configuration before its commit", async () => {
    const { node } = await createNode();
    const payload = {
      oldPeers: [node.getNodeId()],
      newPeers: [node.getNodeId(), "joining-peer"],
    };
    await node.handleAppendEntries({
      term: 2,
      leaderId: node.getNodeId(),
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [
        {
          ...entry(1, 2, 0),
          commandType: RaftCommandType.CHANGE_CONFIG,
          commandPayload: payload,
          checksum: calculateChecksum(payload),
        },
      ],
      leaderCommit: 0,
    });
    expect(node.getActiveConfiguration()).toEqual(payload);
    const config = node.getConfiguration();
    await node.stop();
    const restored = await createNode(config);
    expect(restored.node.getActiveConfiguration()).toEqual(payload);
    const invalid = await restored.node.handleAppendEntries({
      term: 3,
      leaderId: "replacement",
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [
        { ...entry(1, 3, 5), commandType: RaftCommandType.CHANGE_CONFIG },
      ],
      leaderCommit: 0,
    });
    expect(invalid.success).toBe(false);
    expect(restored.node.getActiveConfiguration()).toEqual(payload);
    await restored.node.handleAppendEntries({
      term: 3,
      leaderId: "replacement",
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [entry(1, 3, 5)],
      leaderCommit: 1,
    });
    expect(restored.node.getActiveConfiguration()).toEqual({
      newPeers: [node.getNodeId()],
    });
  });

  it.each([0, 6])(
    "preserves hard state and uncovered logs across WAL compaction at index %i",
    async (boundary) => {
      const { node, config } = await createNode();
      await node.stop();
      const dataDir = join(config.persistence.dataDir, "compaction");
      const options = {
        dataDir,
        maxSegmentSize: 300,
        maxWalSize: 600,
        syncInterval: 0,
        compressionEnabled: false,
        checksumEnabled: true,
      };
      const writer = new WALEngine(options, node.getLogger());
      wals.push(writer);
      await writer.initialize();
      await writer.appendMetadata({
        term: 9,
        votedFor: "candidate",
        commitIndex: 12,
      });
      for (let i = 1; i <= 12; i++) await writer.appendLogEntry(entry(i, 9, i));
      const before = await writer.getStats();
      if (boundary) {
        await writer.appendSnapshot({
          lastIncludedIndex: boundary,
          lastIncludedTerm: 9,
          data: Buffer.from("[1,2,3,4,5,6]"),
        });
      }
      await writer.compact();
      const after = await writer.getStats();
      if (boundary)
        expect(after.segmentCount).toBeLessThan(before.segmentCount);
      else expect(after.segmentCount).toBe(before.segmentCount);
      await writer.close();
      const reader = new WALEngine(options, node.getLogger());
      wals.push(reader);
      await reader.initialize();
      const state = await new WALRecovery(reader, node.getLogger()).recover();
      expect(state.term).toBe(9);
      expect(state.votedFor).toBe("candidate");
      expect(state.logs.map((log) => log.index)).toEqual(
        Array.from({ length: 12 - boundary }, (_, i) => boundary + i + 1),
      );
    },
  );
});
