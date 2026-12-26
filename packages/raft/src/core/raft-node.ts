import {
  stageSnapshot,
  readSnapshotFile,
  readPartial,
} from "../persistence/snapshot-blocks";
import { negotiate } from "../network/protocol";
import { traceRpc } from "../monitoring/tracing";
import { encodeArchive } from "../persistence/recovery-archive";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import Redis from "ioredis";
import { validateAdaptiveParameters } from "../adaptive/adaptive-consensus";
import type { AdaptiveParameters } from "../adaptive/adaptive-consensus";
import { RaftEvent, RaftCommandType } from "../types";
import type {
  VoteResponse,
  VoteRequest,
  TimeoutNowRequest,
  StateMachine,
  RaftStorage,
  RaftRequest,
  RaftReply,
  RaftMetrics,
  RaftConfiguration,
  PreVoteResponse,
  PreVoteRequest,
  PeerInfo,
  LogEntry,
  InstallSnapshotResponse,
  InstallSnapshotRequest,
  ConfigurationChangePayload,
  AppendEntriesResponse,
  AppendEntriesRequest,
} from "../types";
import { RaftState, RaftEventType, MessageType } from "../constants";
import {
  RaftValidationException,
  RaftStorageException,
  RaftReplicationException,
  RaftException,
} from "../exceptions";
import { RetryStrategy } from "../utils";
import { RaftLogger, RaftEventBus, PeerDiscoveryService } from "../services";
import { VoteWeightCalculator, RaftMetricsCollector } from "../monitoring";
import { RaftNetwork } from "../network";
import { RaftLog } from "./raft-log";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export type ReadConsistency =
  | { mode: "local" | "linearizable" | "lease" }
  | { mode: "bounded-stale"; maxAgeMs: number };

function transferChecksum(
  data: Buffer,
  index: number,
  term: number,
  configuration?: ConfigurationChangePayload,
) {
  return createHash("sha256")
    .update(JSON.stringify([index, term, configuration]))
    .update(data)
    .digest("hex");
}

function encodeSnapshot(
  data: Buffer,
  configuration: ConfigurationChangePayload,
  index: number,
  term: number,
): Buffer {
  const header = JSON.stringify({ index, term, configuration });
  const digest = createHash("sha256").update(header).update(data).digest("hex");
  return Buffer.concat([Buffer.from(`RAFT1 ${digest} ${header}\n`), data]);
}

export function verifySnapshot(
  bytes: Buffer,
  index: number,
  term: number,
): void {
  if (bytes.subarray(0, 6).toString() !== "RAFT1 ")
    throw new RaftStorageException("Expected a checksummed snapshot");
  decodeSnapshot(bytes, index, term);
}

function decodeSnapshot(bytes: Buffer, index: number, term: number) {
  // Legacy files contained only the application's bytes.
  if (bytes.subarray(0, 6).toString() !== "RAFT1 ")
    return { data: bytes, configuration: undefined };
  const end = bytes.indexOf(10);
  const data = bytes.subarray(end + 1);
  const match = /^RAFT1 ([a-f0-9]{64}) (.+)$/.exec(
    bytes.toString("utf8", 0, end),
  );
  const header = match?.[2];
  if (
    !header ||
    createHash("sha256").update(header).update(data).digest("hex") !==
      match?.[1]
  )
    throw new RaftStorageException("Invalid snapshot checksum");
  const metadata = JSON.parse(header);
  if (
    metadata.index !== index ||
    metadata.term !== term ||
    !validMembership(metadata.configuration)
  )
    throw new RaftStorageException("Invalid snapshot metadata");
  return {
    data,
    configuration: metadata.configuration as ConfigurationChangePayload,
  };
}

function validMembership(value: unknown): value is ConfigurationChangePayload {
  if (!value || typeof value !== "object" || !("newPeers" in value))
    return false;
  const validPeers = (peers: unknown) =>
    Array.isArray(peers) &&
    peers.length > 0 &&
    peers.every((id) => typeof id === "string" && id.length > 0) &&
    new Set(peers).size === peers.length;
  if ("learners" in value && value.learners !== undefined) {
    if (
      !Array.isArray(value.learners) ||
      (value.learners.length && !validPeers(value.learners))
    )
      return false;
    const voters = new Set([
      ...(Array.isArray(value.newPeers) ? value.newPeers : []),
      ...("oldPeers" in value && Array.isArray(value.oldPeers)
        ? value.oldPeers
        : []),
    ]);
    if (value.learners.some((id) => voters.has(id))) return false;
  }
  return (
    validPeers(value.newPeers) &&
    (!("oldPeers" in value) ||
      value.oldPeers === undefined ||
      validPeers(value.oldPeers))
  );
}

export class RaftNode<TCommand = unknown> extends EventEmitter {
  private readonly config: RaftConfiguration;
  private readonly admitted?: Set<string>;
  private checkAdmission(id: string) {
    if (this.admitted && !this.admitted.has(id))
      throw new RaftValidationException("Node not admitted");
  }
  private checkMembership(value: unknown) {
    if (!this.admitted) return;
    if (!validMembership(value))
      throw new RaftValidationException("Invalid proposed membership");
    for (const id of [
      ...value.newPeers,
      ...(value.oldPeers ?? []),
      ...(value.learners ?? []),
    ])
      this.checkAdmission(id);
  }
  private readonly storage: Redis;
  private readonly persistence: RaftStorage;
  private readonly log: RaftLog<TCommand>;
  private readonly network: RaftNetwork;
  private readonly metrics: RaftMetricsCollector;
  private readonly weightCalculator: VoteWeightCalculator;
  private readonly eventBus: RaftEventBus;
  private readonly logger: RaftLogger;
  private readonly retry: RetryStrategy;
  private readonly peerDiscovery: PeerDiscoveryService;
  private readonly stateMachine: StateMachine<TCommand>;

  // Raft state
  private state: RaftState = RaftState.FOLLOWER;
  private currentTerm: number = 0;
  private votedFor: string | null = null;
  private commitIndex: number = 0;
  private lastApplied: number = 0;

  // Leader state
  private nextIndex: Map<string, number> = new Map();
  private matchIndex: Map<string, number> = new Map();

  // Timers
  private electionTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private metricsTimer: NodeJS.Timeout | null = null;
  private deadPeerCleanupTimer: NodeJS.Timeout | null = null;

  // Snapshot metadata
  private latestSnapshotMeta: {
    lastIncludedIndex: number;
    lastIncludedTerm: number;
    filePath: string;
  } | null = null;

  // Cluster Configuration State
  private committedConfiguration: ConfigurationChangePayload;
  private pendingConfiguration: ConfigurationChangePayload | undefined;

  private get activeConfiguration(): ConfigurationChangePayload {
    return this.pendingConfiguration ?? this.committedConfiguration;
  }

  private refreshPendingConfiguration(): void {
    this.pendingConfiguration = undefined;
    for (
      let index = this.log.getLastIndex();
      index > this.lastApplied;
      index--
    ) {
      const entry = this.log.getEntry(index);
      if (entry?.commandType === RaftCommandType.CHANGE_CONFIG) {
        this.pendingConfiguration =
          entry.commandPayload as ConfigurationChangePayload;
        break;
      }
    }
  }

  // Redis message listener control
  private listenerActive = false;
  private redisListener: Redis | undefined; // Separate Redis connection for blocking operations

  private initialized = false;
  private lastLeaderContact = 0;
  private lastLeaderId: string | undefined;
  private lastLeaderTerm = 0;
  private leadershipTransferInProgress = false;
  private draining = false;
  private messageLoop: Promise<void> | undefined;
  private electionInProgress = false;
  private readonly replications = new Map<string, Promise<void>>();
  private stateMachineTask: Promise<void> = Promise.resolve();
  private changingMembership = false;
  private readonly contacts = new Map<string, number>();
  private leadershipStarted = 0;
  private votesBlockedUntil = 0;
  private confirmedRead:
    | {
        started: number;
        leaseUntil: number;
        configuration: ConfigurationChangePayload;
        term: number;
      }
    | undefined;
  private leaderBarrier: number | undefined;
  private incomingSnapshot: { identity: string; offset: number } | undefined;
  private snapshotTask: Promise<void> | undefined;

  constructor(
    config: RaftConfiguration,
    stateMachine: StateMachine<TCommand>,
    private readonly sharedStorage?: Redis,
  ) {
    super();
    if (
      config.protocolVersions !== undefined &&
      (!Array.isArray(config.protocolVersions) ||
        !config.protocolVersions.length ||
        config.protocolVersions.length > 2 ||
        config.protocolVersions.some((v) => v !== 1 && v !== 2))
    )
      throw new RaftValidationException("Invalid protocol versions");
    if (config.admittedNodes !== undefined) {
      if (
        !Array.isArray(config.admittedNodes) ||
        config.admittedNodes.some((id) => typeof id !== "string" || !id.trim())
      )
        throw new RaftValidationException("Invalid admission policy");
      this.admitted = new Set(config.admittedNodes);
      this.checkAdmission(config.nodeId);
      this.checkMembership({ newPeers: config.peers });
    }
    for (const value of [
      config.network.batchSize,
      config.network.maxPendingEntries,
      config.network.pipelineDepth,
      config.network.snapshotChunkBytes,
      config.persistence.snapshotBlockBytes,
      config.network.replicationTimeout,
    ]) {
      if (
        value !== undefined &&
        (!Number.isSafeInteger(value) || value <= 0 || value > 2147483647)
      )
        throw new RaftValidationException("Invalid replication limit");
    }
    if ((config.network.pipelineDepth ?? 1) > 1 && !config.network.batchSize)
      throw new RaftValidationException(
        "Replication pipeline requires a batch size",
      );
    if (
      config.leaderLeaseMs !== undefined &&
      (!Number.isSafeInteger(config.leaderLeaseMs) ||
        config.leaderLeaseMs < 1 ||
        2 * config.leaderLeaseMs >= config.electionTimeout[0])
    )
      throw new RaftValidationException(
        "Leader lease must be positive and shorter than half the minimum election timeout",
      );
    const priority = config.electionPriority ?? 0;
    if (!Number.isFinite(priority) || priority < 0 || priority > 1)
      throw new RaftValidationException(
        "Election priority must be between zero and one",
      );
    this.config = config;
    if (
      Object.values(config.voting.weights ?? {}).some(
        (weight) => !Number.isFinite(weight) || weight <= 0,
      )
    ) {
      throw new RaftValidationException(
        "Voting weights must be positive finite numbers",
      );
    }
    this.stateMachine = stateMachine;
    this.logger = new RaftLogger(config.logging);
    this.retry = new RetryStrategy(config.retry);
    this.metrics = new RaftMetricsCollector(config.metrics);
    this.eventBus = new RaftEventBus();

    const redisOptions: {
      host: string;
      port: number;
      db: number;
      password?: string;
    } = {
      host: config.redis.host,
      port: config.redis.port,
      db: config.redis.db || 0,
    };

    if (config.redis.password) {
      redisOptions.password = config.redis.password;
    }

    if (config.transport && !config.peers?.length)
      throw new RaftValidationException(
        "Custom transport requires explicit voters",
      );
    this.storage =
      sharedStorage ??
      new Redis({
        ...redisOptions,
        lazyConnect: !!(config.transport && config.storage),
      });

    this.persistence = config.storage ?? this.storage;
    this.log = new RaftLog<TCommand>(
      this.persistence,
      config.nodeId,
      this.logger,
      config,
    );
    this.peerDiscovery = new PeerDiscoveryService(
      this.storage,
      config,
      this.logger,
    );
    // Initialize activeConfiguration based on initial peers from config or discovery.
    // For now, let's assume PeerDiscoveryService provides the initial list.
    // This will be overridden by any configuration log entries during recovery or later changes.
    // At the very start, before peerDiscovery is fully active or log is processed,
    // config.peers might be the source if provided.
    // A more robust init might happen in start() after peerDiscovery.start()
    this.committedConfiguration = { newPeers: config.peers || [] };

    this.network = new RaftNetwork(
      config,
      this.retry,
      this.logger,
      this.peerDiscovery,
      this.metrics,
      this.storage,
    );
    this.weightCalculator = new VoteWeightCalculator(
      config.voting,
      this.metrics,
      this.peerDiscovery,
    );

    this.initializeEventHandlers();
  }

  public async start(): Promise<void> {
    if (this.listenerActive) return;
    try {
      if (this.storage.status === "end") await this.storage.connect();
      // A restarted voter must outwait any promise made before its crash.
      if (this.config.leaderLeaseMs)
        this.votesBlockedUntil =
          performance.now() + 2 * this.config.leaderLeaseMs;
      this.network.resume();
      if (!this.initialized) await this.loadPersistedState(); // Loads term, votedFor, commitIndex, lastApplied, and activeConfiguration

      // Initialize WAL if enabled
      await this.log.initializeWALEngine();

      if (!this.initialized) {
        const recovered = await this.log.loadFromStorage();
        if (recovered) {
          if (recovered.term > this.currentTerm) {
            this.currentTerm = recovered.term;
            this.votedFor = recovered.votedFor;
          } else if (recovered.term === this.currentTerm) {
            if (
              this.votedFor &&
              recovered.votedFor &&
              this.votedFor !== recovered.votedFor
            ) {
              throw new RaftStorageException(
                "Conflicting votes in Redis and WAL",
              );
            }
            this.votedFor ??= recovered.votedFor;
          }
          this.commitIndex = Math.max(this.commitIndex, recovered.commitIndex);
        }
        this.lastApplied = 0;
        const neededSnapshot = this.log.getFirstIndex() - 1;
        await this.loadLatestSnapshotFromDisk();
        if (
          this.lastApplied < neededSnapshot ||
          this.commitIndex > this.log.getLastIndex()
        ) {
          throw new RaftStorageException(
            "Incomplete committed history: restore the missing snapshot or log",
          );
        }
        this.refreshPendingConfiguration();
        await this.applyCommittedEntries();
      }
      this.state = RaftState.FOLLOWER;
      this.lastLeaderId = undefined;
      this.checkMembership(this.committedConfiguration);
      this.checkMembership(this.activeConfiguration);
      this.initialized = true;

      if (this.config.transport) {
        await this.config.transport.start(async (message) => {
          if (
            !this.isRunning() ||
            message.clusterId !== this.config.clusterId ||
            message.to !== this.config.nodeId ||
            !message.from
          )
            throw new RaftValidationException(
              "Unexpected transport destination or stopped node",
            );
          return this.dispatchRequest(message);
        });
        this.listenerActive = true;
      } else {
        await this.peerDiscovery.start();
        this.startRedisMessageListener();
      }

      // If activeConfiguration wasn't loaded from persisted state (e.g. fresh start),
      // initialize it based on discovered peers.
      // This ensures that even on a fresh start, the node knows its initial peers for consensus.
      if (
        this.activeConfiguration.newPeers.length === 0 &&
        (!this.activeConfiguration.oldPeers ||
          this.activeConfiguration.oldPeers.length === 0)
      ) {
        const discoveredPeers = this.peerDiscovery.getPeers();
        // Also include self in the initial configuration if not already via discovery
        const initialPeers = Array.from(
          new Set([...discoveredPeers, this.config.nodeId]),
        );
        this.committedConfiguration = { newPeers: initialPeers };
        this.logger.info(
          "Initialized activeConfiguration with discovered peers",
          { peers: initialPeers },
        );
      }

      this.network.initializeCircuitBreakers();

      // Initialize metrics immediately
      await this.updateMetrics();

      // Start background tasks
      this.startMetricsCollection();
      this.startDeadPeerCleanup();

      // Delay election timer to allow for peer discovery
      this.delayedElectionStart();

      this.logger.info("Raft node started", {
        nodeId: this.config.nodeId,
        clusterId: this.config.clusterId,
        state: this.state,
        term: this.currentTerm,
      });

      this.publishEvent(RaftEventType.STATE_CHANGE, {
        state: this.state,
        term: this.currentTerm,
      });
      this.publishEvent(RaftEventType.NODE_STARTED);
    } catch (error) {
      this.logger.fatal("Failed to start Raft node", {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        nodeId: this.config.nodeId,
      });
      throw new RaftException(
        `Failed to start node: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  public async drain(targetPeerId?: string): Promise<void> {
    if (!this.isRunning()) return;
    if (
      this.draining ||
      this.electionInProgress ||
      this.changingMembership ||
      this.leadershipTransferInProgress ||
      this.pendingConfiguration ||
      this.activeConfiguration.oldPeers
    )
      throw new RaftValidationException(
        "Cannot drain during a node transition",
      );
    this.draining = true;
    try {
      if (this.state === RaftState.LEADER) {
        const voters = this.getPeers().filter(
          (id) => id !== this.config.nodeId,
        );
        const target =
          targetPeerId ??
          voters
            .filter((id) => this.canContact(id))
            .sort(
              (a, b) =>
                (this.matchIndex.get(b) ?? 0) - (this.matchIndex.get(a) ?? 0),
            )[0];
        if (voters.length && !target)
          throw new RaftValidationException(
            "No available voter for leadership transfer",
          );
        await this.waitForLogEntryCommitment(
          this.log.getLastIndex(),
          this.config.network.replicationTimeout ??
            this.config.network.requestTimeout,
        );
        if (target !== undefined) await this.transferLeadership(target);
      }
      await this.stop();
    } finally {
      this.draining = false;
    }
  }

  public async stop(): Promise<void> {
    this.clearTimers();
    this.listenerActive = false;
    this.stepDown("stop");

    // Shutdown network layer first - this cancels all pending brpop calls
    // via Promise.race so they resolve immediately instead of blocking
    try {
      this.network.shutdown();
    } catch (error) {
      this.logger.warn("Error shutting down network", { error });
    }

    // Stop Redis listener
    if (this.redisListener) {
      try {
        this.redisListener.disconnect();
        this.redisListener = undefined;
      } catch (error) {
        this.logger.error("Error disconnecting Redis listener", {
          error,
          nodeId: this.config.nodeId,
        });
      }
    }

    if (this.config.transport) {
      try {
        await this.config.transport.stop();
      } catch (error) {
        this.logger.warn("Error stopping transport", { error });
      }
    }
    await this.messageLoop;
    await Promise.allSettled(this.replications.values());
    await this.stateMachineTask;

    try {
      if (!this.config.transport) await this.peerDiscovery.stop();
    } catch (error) {
      this.logger.warn("Error stopping peer discovery", { error });
    }

    try {
      // Close WAL if enabled
      await this.log.closeWAL();
    } catch (error) {
      this.logger.warn("Error closing WAL", { error });
    }

    try {
      // Clean up this node's message queue before closing Redis
      if (this.storage.status === "ready") {
        if (!this.config.transport)
          await this.storage.del(
            `raft:cluster:${this.config.clusterId}:queue:${this.config.nodeId}`,
          );
        if (!this.sharedStorage) {
          const ended = new Promise<void>((resolve) =>
            this.storage.once("end", resolve),
          );
          await this.storage.quit();
          this.storage.disconnect();
          await ended;
        }
      }
    } catch (error) {
      this.logger.warn("Error closing Redis connection", { error });
    }

    this.logger.info("Raft node stopped", { nodeId: this.config.nodeId });
    this.publishEvent(RaftEventType.NODE_STOPPED);
  }

  // This is a simplified appendLog for application data.
  // For config changes, changeClusterConfiguration will call a more specific log append.
  public async appendLog(
    applicationCommandPayload: TCommand,
  ): Promise<boolean> {
    if (this.state !== RaftState.LEADER || !this.listenerActive) {
      throw new RaftValidationException(
        "Only a running leader can append logs",
      );
    }

    if (this.draining) throw new RaftValidationException("Node is draining");
    if (this.leadershipTransferInProgress)
      throw new RaftValidationException("Leadership transfer is in progress");

    const limit = this.config.network.maxPendingEntries;
    if (
      limit !== undefined &&
      this.log.getLastIndex() - this.lastApplied >= limit
    )
      throw new RaftReplicationException("Replication backlog is full");
    this.stateMachine.validateCommand?.(applicationCommandPayload);
    const started = performance.now();
    try {
      // For regular app commands, commandType is APPLICATION
      const index = await this.log.appendEntry(
        this.currentTerm,
        RaftCommandType.APPLICATION,
        applicationCommandPayload,
      );

      // Update leader's own matchIndex so advanceCommitIndex counts the leader
      this.matchIndex.set(this.config.nodeId, index);

      this.publishEvent(RaftEventType.LOG_REPLICATED, {
        index,
        commandPayload: applicationCommandPayload,
        term: this.currentTerm,
      });

      // Trigger replication to followers
      await this.replicateLogToFollowers();
      await this.waitForLogEntryCommitment(
        index,
        this.config.network.replicationTimeout ??
          this.config.network.requestTimeout,
      );

      this.metrics.recordCommit(performance.now() - started);
      // After successfully appending and replicating, check for snapshotting
      // This might need to be tied to the actual commitment and application of the log entry.
      await this.maybeCreateSnapshot();

      return true;
    } catch (error) {
      this.logger.error("Failed to append application log", {
        error,
        nodeId: this.config.nodeId,
      });
      throw new RaftReplicationException(
        `Failed to append application log: ${error}`,
      );
    }
  }

  public getState(): RaftState {
    return this.state;
  }

  public isRunning(): boolean {
    return this.listenerActive;
  }

  public getLeaderId(): string | null {
    if (!this.isRunning()) return null;
    if (this.state === RaftState.LEADER) return this.config.nodeId;
    return this.state === RaftState.FOLLOWER &&
      this.lastLeaderTerm === this.currentTerm
      ? (this.lastLeaderId ?? null)
      : null;
  }

  public async read<T>(
    view: () => T,
    policy: ReadConsistency = { mode: "linearizable" },
  ): Promise<T> {
    if (!this.isRunning())
      throw new RaftValidationException("Cannot read from a stopped node");
    if (policy.mode === "local") return view();
    if (policy.mode === "lease") {
      const lease = this.config.leaderLeaseMs;
      if (!lease)
        throw new RaftValidationException("Leader leases are disabled");
      const confirmed = this.confirmedRead;
      if (
        !confirmed ||
        this.state !== RaftState.LEADER ||
        this.currentTerm !== confirmed.term ||
        this.activeConfiguration !== confirmed.configuration ||
        this.lastApplied < this.commitIndex ||
        performance.now() >= confirmed.leaseUntil
      )
        await this.confirmRead(this.leadershipTransferInProgress ? 0 : lease);
      return view();
    }
    if (policy.mode === "bounded-stale") {
      if (!Number.isSafeInteger(policy.maxAgeMs) || policy.maxAgeMs < 0)
        throw new RaftValidationException("Invalid maximum read age");
      const confirmed = this.confirmedRead;
      if (
        confirmed &&
        this.state === RaftState.LEADER &&
        this.currentTerm === confirmed.term &&
        this.activeConfiguration === confirmed.configuration &&
        performance.now() - confirmed.started < policy.maxAgeMs
      )
        return view();
    } else if (policy.mode !== "linearizable") {
      throw new RaftValidationException("Invalid read consistency");
    }
    await this.readIndex();
    return view();
  }

  public async readIndex(): Promise<number> {
    return this.confirmRead(0);
  }

  private async confirmRead(leaseMs: number): Promise<number> {
    const started = performance.now();
    const term = this.currentTerm;
    const index = this.commitIndex;
    const configuration = this.activeConfiguration;
    if (
      !this.isRunning() ||
      this.state !== RaftState.LEADER ||
      this.leaderBarrier === undefined ||
      index < this.leaderBarrier
    )
      throw new RaftValidationException(
        "ReadIndex requires a leader with a current-term commit",
      );

    const voters = new Set([this.config.nodeId]);
    if (leaseMs)
      this.votesBlockedUntil = Math.max(
        this.votesBlockedUntil,
        started + 2 * leaseMs,
      );
    const promised = new Set([this.config.nodeId]);
    // Do not reuse heartbeats started before the read.
    if (!this.hasQuorum(voters)) {
      const probe: AppendEntriesRequest = {
        term,
        leaderId: this.config.nodeId,
        prevLogIndex: index,
        prevLogTerm: term,
        leaderCommit: index,
        ...(leaseMs ? { leaseMs } : {}),
        entries: [],
      };
      await Promise.all(
        this.getPeers()
          .filter((id) => id !== this.config.nodeId && this.canContact(id))
          .map(async (id) => {
            const reply = await this.network
              .sendAppendEntries(id, probe)
              .catch(() => undefined);
            if (!reply) return;
            if (reply.term > this.currentTerm)
              await this.becomeFollower(reply.term);
            if (
              reply.term === term &&
              reply.success &&
              reply.lastLogIndex >= index
            ) {
              voters.add(id);
              if (reply.leaseGranted === true) promised.add(id);
            }
          }),
      );
    }
    await this.stateMachineTask;
    if (
      !this.isRunning() ||
      this.state !== RaftState.LEADER ||
      term !== this.currentTerm ||
      configuration !== this.activeConfiguration ||
      this.lastApplied < index ||
      !this.hasQuorum(voters)
    )
      throw new RaftReplicationException(
        "ReadIndex could not confirm an applied quorum",
      );
    const leaseUntil =
      leaseMs && this.hasQuorum(promised) ? started + leaseMs : 0;
    this.confirmedRead = { started, configuration, term, leaseUntil };
    return index;
  }

  public async forceElection(): Promise<void> {
    if (!this.isRunning()) {
      throw new RaftValidationException(
        "Cannot start an election on a stopped node",
      );
    }
    this.clearElectionTimer();
    await this.startElection();
  }

  public getCurrentTerm(): number {
    return this.currentTerm;
  }

  public getNodeId(): string {
    return this.config.nodeId;
  }

  public getLog(): RaftLog {
    return this.log;
  }

  public getCommitIndex(): number {
    return this.commitIndex;
  }

  public getLastApplied(): number {
    return this.lastApplied;
  }

  public getLastLeaderContact(): Date | undefined {
    return this.state === RaftState.FOLLOWER &&
      this.getLeaderId() &&
      this.lastLeaderContact
      ? new Date(this.lastLeaderContact)
      : undefined;
  }

  public getReplicationLag(): Record<string, number> {
    if (this.state !== RaftState.LEADER) return {};
    const last = this.log.getLastIndex();
    return Object.fromEntries(
      [...this.getPeers(), ...this.getLearners()]
        .filter((id) => id !== this.config.nodeId)
        .map((id) => [id, Math.max(0, last - (this.matchIndex.get(id) ?? 0))]),
    );
  }

  public getMetrics(): RaftMetrics | undefined {
    return this.metrics.getMetrics(this.config.nodeId);
  }

  public async getPrometheusMetrics(): Promise<string> {
    return await this.metrics.getPrometheusMetrics();
  }

  public getActiveConfiguration(): ConfigurationChangePayload {
    return structuredClone(this.activeConfiguration);
  }

  public getLearners(): string[] {
    return [...(this.activeConfiguration.learners ?? [])];
  }

  public getPeers(): string[] {
    // Returns the list of voting members based on the current phase of configuration change.
    if (
      this.activeConfiguration.oldPeers &&
      this.activeConfiguration.oldPeers.length > 0
    ) {
      // Joint consensus: C_old,new. Voters are union of old and new.
      return Array.from(
        new Set([
          ...this.activeConfiguration.oldPeers,
          ...this.activeConfiguration.newPeers,
        ]),
      );
    }
    // Simple configuration: C_old or C_new.
    return [...this.activeConfiguration.newPeers];
  }

  public applyAdaptiveParameters(parameters: AdaptiveParameters): void {
    validateAdaptiveParameters(parameters);
    const {
      electionTimeout,
      heartbeatInterval,
      batchSize,
      replicationTimeout,
    } = parameters;
    this.config.electionTimeout = [...electionTimeout];
    this.config.heartbeatInterval = heartbeatInterval;
    this.config.network = {
      ...this.config.network,
      batchSize,
      replicationTimeout,
    };
    if (!this.isRunning()) return;
    if (this.state === RaftState.LEADER) this.startHeartbeatTimer();
    else if (!this.electionInProgress) this.startElectionTimer();
  }

  public getConfiguration(): RaftConfiguration {
    return this.config;
  }

  public getLogger(): RaftLogger {
    return this.logger;
  }

  public getMetricsCollector(): RaftMetricsCollector {
    return this.metrics;
  }

  /**
   * Returns the set of peers that constitute the C_old configuration during joint consensus,
   * or the current set of peers if not in joint consensus.
   */
  private getOldConfigPeers(): string[] {
    if (
      this.activeConfiguration.oldPeers &&
      this.activeConfiguration.oldPeers.length > 0
    ) {
      return this.activeConfiguration.oldPeers;
    }
    return this.activeConfiguration.newPeers; // In C_new or initial C_old state
  }

  /**
   * Returns the set of peers that constitute the C_new configuration (either target of joint consensus or current).
   */
  private getNewConfigPeers(): string[] {
    return this.activeConfiguration.newPeers;
  }

  private canContact(id: string): boolean {
    return !!this.config.transport || !!this.peerDiscovery.getPeerInfo(id);
  }

  public getPeerInfo(nodeId: string): PeerInfo | undefined {
    return this.peerDiscovery.getPeerInfo(nodeId);
  }

  private initializeEventHandlers(): void {
    this.eventBus.on(RaftEventType.STATE_CHANGE, (event: RaftEvent) => {
      this.emit("stateChange", event.data);
    });

    this.eventBus.on(RaftEventType.LEADER_ELECTED, (event: RaftEvent) => {
      this.emit("leaderElected", event.data);
    });

    this.peerDiscovery.on(
      RaftEventType.PEER_DISCOVERED,
      (peerInfo: PeerInfo) => {
        this.logger.info("New peer discovered", { peerId: peerInfo.nodeId });
        this.network.updateCircuitBreakers();
        this.publishEvent(RaftEventType.PEER_DISCOVERED, {
          peerId: peerInfo.nodeId,
        });
      },
    );

    this.peerDiscovery.on(RaftEventType.PEER_LOST, (peerInfo: PeerInfo) => {
      this.logger.info("Peer lost", { peerId: peerInfo.nodeId });
      this.network.updateCircuitBreakers();
      this.publishEvent(RaftEventType.PEER_LOST, { peerId: peerInfo.nodeId });

      // Discovery loss does not change the voting configuration.
    });
  }

  private publishEvent(
    type: RaftEventType,
    data: Record<string, unknown> = {},
  ): void {
    const event = new RaftEvent(type, this.config.nodeId, data);
    this.eventBus.publish(event);
    this.emit("raftEvent", event);
  }

  private startElectionTimer(): void {
    this.clearElectionTimer();
    const timeout = this.getRandomElectionTimeout();

    this.electionTimer = setTimeout(() => {
      void this.startElection();
    }, timeout);
  }

  private startHeartbeatTimer(): void {
    this.clearHeartbeatTimer();

    this.heartbeatTimer = setInterval(() => {
      void this.sendHeartbeats();
    }, this.config.heartbeatInterval);
  }

  private startMetricsCollection(): void {
    if (this.config.metrics.enableInternal) {
      this.metricsTimer = setInterval(() => {
        void this.updateMetrics();
      }, this.config.metrics.collectionInterval);
    }
  }

  private startDeadPeerCleanup(): void {
    // Run cleanup every 20 seconds
    this.deadPeerCleanupTimer = setInterval(() => {
      void this.cleanupDeadPeers();
    }, 20000);
  }

  private delayedElectionStart(): void {
    // Wait for peer discovery to complete before starting election timer
    // This prevents premature single-node elections during startup
    const startupGracePeriod = 2000; // 2 seconds to allow peer registration

    this.logger.info("Delaying election start for peer discovery", {
      gracePeriod: startupGracePeriod,
      nodeId: this.config.nodeId,
    });

    this.electionTimer = setTimeout(() => {
      if (!this.listenerActive) return;
      // Check if we discovered any peers during grace period
      const discoveredPeers = this.peerDiscovery
        .getPeers()
        .filter((p) => p !== this.config.nodeId);

      this.logger.info("Starting election timer after grace period", {
        discoveredPeers: discoveredPeers.length,
        nodeId: this.config.nodeId,
      });

      if (
        this.currentTerm === 0 &&
        this.commitIndex === 0 &&
        !this.config.peers?.length
      ) {
        this.committedConfiguration = {
          newPeers: [...new Set([this.config.nodeId, ...discoveredPeers])],
        };
      }
      this.startElectionTimer();
    }, startupGracePeriod);
  }

  private async cleanupDeadPeers(): Promise<void> {
    try {
      const deadPeers = this.network.getDeadPeers();

      if (deadPeers.length > 0) {
        this.logger.info("Cleaning up dead peers", {
          deadPeers,
          count: deadPeers.length,
          nodeId: this.config.nodeId,
        });

        for (const peerId of deadPeers) {
          // Remove from peer discovery
          this.peerDiscovery.removePeer(peerId);

          // Remove from network layer
          this.network.removePeer(peerId);

          // Remove from leader state if we're the leader
          if (this.state === RaftState.LEADER) {
            this.nextIndex.delete(peerId);
            this.matchIndex.delete(peerId);
          }

          this.logger.info("Removed dead peer", {
            peerId,
            nodeId: this.config.nodeId,
          });
        }
      }
    } catch (error) {
      this.logger.error("Failed to cleanup dead peers", {
        error: error instanceof Error ? error.message : String(error),
        nodeId: this.config.nodeId,
      });
    }
  }

  private clearTimers(): void {
    this.clearElectionTimer();
    this.clearHeartbeatTimer();
    this.clearMetricsTimer();
    this.clearDeadPeerCleanupTimer();
  }

  private clearElectionTimer(): void {
    if (this.electionTimer) {
      clearTimeout(this.electionTimer);
      this.electionTimer = null;
    }
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearMetricsTimer(): void {
    if (this.metricsTimer) {
      clearInterval(this.metricsTimer);
      this.metricsTimer = null;
    }
  }

  private clearDeadPeerCleanupTimer(): void {
    if (this.deadPeerCleanupTimer) {
      clearInterval(this.deadPeerCleanupTimer);
      this.deadPeerCleanupTimer = null;
    }
  }

  private getRandomElectionTimeout(): number {
    const [min, max] = this.config.electionTimeout;
    // Bias the draw toward the lower bound while keeping randomized timeouts.
    const draw = Math.random() ** (1 + (this.config.electionPriority ?? 0));
    return Math.floor(draw * (max - min + 1)) + min;
  }

  private async startElection(triggeredByTimeoutNow = false): Promise<void> {
    if (this.draining || (this.electionInProgress && !triggeredByTimeoutNow))
      return;
    while (this.electionInProgress && this.listenerActive)
      await new Promise((resolve) => setTimeout(resolve, 10));
    if (!this.listenerActive || this.state === RaftState.LEADER) return;
    this.electionInProgress = true;
    try {
      await this.runElection(triggeredByTimeoutNow);
    } finally {
      this.electionInProgress = false;
      if (this.listenerActive && this.getState() !== RaftState.LEADER)
        this.startElectionTimer();
    }
  }

  private hasQuorum(voters: Set<string>): boolean {
    const weights = this.config.voting.enableWeighting
      ? this.config.voting.weights
      : undefined;
    const majority = (peers: string[]) => {
      const total = peers.reduce(
        (sum, peer) => sum + (weights?.[peer] ?? 1),
        0,
      );
      const received = peers.reduce(
        (sum, peer) => sum + (voters.has(peer) ? (weights?.[peer] ?? 1) : 0),
        0,
      );
      return total > 0 && received > total / 2;
    };
    return (
      majority(this.getNewConfigPeers()) && majority(this.getOldConfigPeers())
    );
  }

  private async runElection(triggeredByTimeoutNow: boolean): Promise<void> {
    if (!this.getPeers().includes(this.config.nodeId)) return;
    const startingTerm = this.currentTerm;
    const peers = this.getPeers().filter(
      (peer) => peer !== this.config.nodeId && this.canContact(peer),
    );
    if (!triggeredByTimeoutNow) {
      const request: PreVoteRequest = {
        term: startingTerm + 1,
        candidateId: this.config.nodeId,
        lastLogIndex: this.log.getLastIndex(),
        lastLogTerm: this.log.getLastTerm(),
      };
      const votes = new Set([this.config.nodeId]);
      await Promise.all(
        peers.map(async (peer) => {
          try {
            const response = await this.network.sendPreVoteRequest(
              peer,
              request,
            );
            if (response.term > this.currentTerm)
              await this.becomeFollower(response.term);
            if (response.voteGranted) votes.add(peer);
          } catch {
            /* Unreachable members still count toward the required quorum. */
          }
        }),
      );
      if (!this.hasQuorum(votes)) return;
    }
    if (
      !this.listenerActive ||
      performance.now() < this.votesBlockedUntil ||
      this.currentTerm !== startingTerm ||
      this.state === RaftState.LEADER
    )
      return;
    try {
      this.state = RaftState.CANDIDATE;
      const electionTerm = ++this.currentTerm;
      this.votedFor = this.config.nodeId;
      await this.persistState();
      await this.peerDiscovery.updatePeerState(
        this.config.nodeId,
        this.state,
        electionTerm,
      );
      this.metrics.incrementCounter("raft_elections_total", {
        node_id: this.config.nodeId,
        cluster_id: this.config.clusterId,
      });
      this.publishEvent(RaftEventType.STATE_CHANGE, {
        state: this.state,
        term: electionTerm,
      });
      const responses = await this.requestVotes();
      const higherTerm = Math.max(
        electionTerm,
        ...Array.from(responses.values(), (vote) => vote.term),
      );
      if (higherTerm > this.currentTerm) await this.becomeFollower(higherTerm);
      if (
        !this.listenerActive ||
        this.getState() !== RaftState.CANDIDATE ||
        this.currentTerm !== electionTerm
      )
        return;
      const granted = new Set([this.config.nodeId]);
      for (const [peer, response] of responses)
        if (response.voteGranted) granted.add(peer);
      if (this.hasQuorum(granted)) await this.becomeLeader();
      else await this.becomeFollower();
    } catch (error) {
      if (this.listenerActive) {
        this.logger.error("Election failed", {
          error,
          nodeId: this.config.nodeId,
        });
        await this.becomeFollower();
      }
    }
  }

  private async requestVotes(): Promise<Map<string, VoteResponse>> {
    const voteRequest: VoteRequest = {
      term: this.currentTerm,
      candidateId: this.config.nodeId,
      lastLogIndex: this.log.getLastIndex(),
      lastLogTerm: this.log.getLastTerm(),
      weight: this.weightCalculator.calculateWeight(this.config.nodeId),
    };

    const votes = new Map<string, VoteResponse>();
    const peers = this.getPeers().filter(
      (peer) => peer !== this.config.nodeId && this.canContact(peer),
    );

    const votePromises = peers.map(async (peerId) => {
      try {
        const response = await this.network.sendVoteRequest(
          peerId,
          voteRequest,
        );
        votes.set(peerId, response);

        this.metrics.incrementCounter("raft_votes_total", {
          node_id: this.config.nodeId,
          cluster_id: this.config.clusterId,
          result: response.voteGranted ? "granted" : "denied",
        });

        this.publishEvent(
          response.voteGranted
            ? RaftEventType.VOTE_GRANTED
            : RaftEventType.VOTE_DENIED,
          {
            voter: peerId,
            term: response.term,
            weight: response.voterWeight,
          },
        );
      } catch (error) {
        this.logger.warn("Failed to get vote from peer", { peerId, error });
      }
    });

    await Promise.allSettled(votePromises);
    return votes;
  }

  private async becomeLeader(): Promise<void> {
    // Don't become leader if the node is shutting down
    if (!this.listenerActive) {
      this.logger.debug("Skipping becomeLeader - node is shutting down", {
        nodeId: this.config.nodeId,
      });
      return;
    }

    this.leaderBarrier = undefined;
    const electionTerm = this.currentTerm;
    this.confirmedRead = undefined;
    this.contacts.clear();
    this.leadershipStarted = performance.now();
    this.state = RaftState.LEADER;
    this.clearElectionTimer();
    this.startHeartbeatTimer();

    // Initialize leader state: per Raft spec, nextIndex is initialized to
    // leader's last log index + 1, and matchIndex to 0.
    const lastLogIndex = this.log.getLastIndex();
    this.nextIndex.clear();
    this.matchIndex.clear();
    const peers = this.config.transport
      ? [...this.getPeers(), ...this.getLearners()]
      : this.peerDiscovery.getPeers();
    for (const peerId of peers) {
      this.nextIndex.set(peerId, lastLogIndex + 1);
      this.matchIndex.set(peerId, 0);
    }
    // Set leader's own matchIndex to its last log index
    this.matchIndex.set(this.config.nodeId, lastLogIndex);

    await this.peerDiscovery.updatePeerState(
      this.config.nodeId,
      this.state,
      this.currentTerm,
    );

    if (this.state !== RaftState.LEADER || this.currentTerm !== electionTerm)
      return;
    this.logger.info("Became leader", {
      term: this.currentTerm,
      nodeId: this.config.nodeId,
    });

    this.metrics.recordElection();
    this.publishEvent(RaftEventType.LEADER_ELECTED, {
      term: this.currentTerm,
      leaderId: this.config.nodeId,
    });

    this.publishEvent(RaftEventType.STATE_CHANGE, {
      state: this.state,
      term: this.currentTerm,
    });

    // Per Raft Section 5.4.2: Upon election, the leader appends a no-op entry to its log.
    // This ensures that entries from previous terms can be committed indirectly once
    // the no-op entry from the current term is committed.
    try {
      const noOpIndex = await this.log.appendEntry(
        this.currentTerm,
        RaftCommandType.NO_OP,
        {} as TCommand,
      );
      if (this.state !== RaftState.LEADER || this.currentTerm !== electionTerm)
        return;
      this.leaderBarrier = noOpIndex;
      this.matchIndex.set(this.config.nodeId, noOpIndex);
      this.logger.info("Appended no-op entry as new leader", {
        index: noOpIndex,
        term: this.currentTerm,
        nodeId: this.config.nodeId,
      });
    } catch (error) {
      if (this.currentTerm === electionTerm) await this.becomeFollower();
      this.logger.error("Failed to append no-op entry", {
        error,
        nodeId: this.config.nodeId,
      });
    }

    await this.advanceCommitIndex();
    // Send initial heartbeat (which will also replicate the no-op entry)
    await this.sendHeartbeats();
  }

  private stepDown(reason: "stop" | "demotion") {
    const wasLeader = this.state === RaftState.LEADER;
    this.leaderBarrier = undefined;
    this.state = RaftState.FOLLOWER;
    if (wasLeader) {
      try {
        this.publishEvent(RaftEventType.LEADERSHIP_LOST, {
          term: this.currentTerm,
          reason,
        });
      } catch (error) {
        this.logger.error("Leadership listener failed", { error });
      }
    }
  }

  private async becomeFollower(term?: number): Promise<void> {
    this.stepDown("demotion");

    if (term && term > this.currentTerm) {
      this.logger.info("Updating term and becoming follower", {
        oldTerm: this.currentTerm,
        newTerm: term,
        nodeId: this.config.nodeId,
      });
      this.currentTerm = term;
      this.votedFor = null;
      // Persist the updated term and cleared votedFor to ensure consistency
      await this.persistState();
    }

    this.clearHeartbeatTimer();
    this.startElectionTimer();

    await this.peerDiscovery.updatePeerState(
      this.config.nodeId,
      this.state,
      this.currentTerm,
    );

    this.logger.info("Became follower", {
      term: this.currentTerm,
      nodeId: this.config.nodeId,
    });

    this.publishEvent(RaftEventType.STATE_CHANGE, {
      state: this.state,
      term: this.currentTerm,
    });
  }

  private hasRecentQuorum(): boolean {
    const cutoff = performance.now() - this.config.electionTimeout[1];
    if (this.leadershipStarted >= cutoff) return true;
    const active = new Set([this.config.nodeId]);
    for (const [id, when] of this.contacts) if (when >= cutoff) active.add(id);
    return this.hasQuorum(active);
  }

  private async sendHeartbeats(): Promise<void> {
    if (this.state !== RaftState.LEADER || !this.listenerActive) {
      return;
    }

    // Per Raft spec, heartbeats are AppendEntries RPCs. When a follower is behind,
    // the heartbeat should include pending entries to replicate. Using replicateLogToPeer
    // handles both cases: empty entries (heartbeat) when up-to-date, or actual entries when behind.
    if (this.config.checkQuorum && !this.hasRecentQuorum()) {
      await this.becomeFollower();
      return;
    }
    const peers = [...this.getPeers(), ...this.getLearners()].filter((peer) =>
      this.canContact(peer),
    );
    const heartbeatPromises = peers.map(async (peerId) => {
      if (peerId === this.config.nodeId) return;

      try {
        await this.replicateLogToPeer(peerId);

        this.metrics.incrementCounter("raft_heartbeats_total", {
          node_id: this.config.nodeId,
          cluster_id: this.config.clusterId,
        });

        this.publishEvent(RaftEventType.HEARTBEAT_RECEIVED, {
          from: peerId,
          success: true,
        });
      } catch (error) {
        this.logger.warn("Failed to send heartbeat", { peerId, error });
      }
    });

    await Promise.allSettled(heartbeatPromises);
    const { oldPeers, newPeers } = this.committedConfiguration;
    if (
      this.state === RaftState.LEADER &&
      oldPeers &&
      !this.changingMembership &&
      !this.pendingConfiguration &&
      this.leaderBarrier !== undefined &&
      this.lastApplied >= this.leaderBarrier
    ) {
      this.changingMembership = true;
      try {
        await this.finishMembershipChange(oldPeers, newPeers);
      } catch (error) {
        this.logger.warn("Failed to resume joint membership", { error });
      } finally {
        this.changingMembership = false;
      }
    }
  }

  private async replicateLogToFollowers(): Promise<void> {
    if (this.state !== RaftState.LEADER) {
      return;
    }

    await Promise.all(
      this.getPeers()
        .filter(
          (peerId) => peerId !== this.config.nodeId && this.canContact(peerId),
        )
        .map((peerId) => this.replicateLogToPeer(peerId)),
    );
    await this.advanceCommitIndex();
  }

  private replicateLogToPeer(peerId: string): Promise<void> {
    const existing = this.replications.get(peerId);
    if (existing) return existing;
    const operation = this.replicateToPeer(peerId).finally(() =>
      this.replications.delete(peerId),
    );
    this.replications.set(peerId, operation);
    return operation;
  }

  private async replicateToPeer(peerId: string): Promise<void> {
    const nextIndex = this.nextIndex.get(peerId) ?? this.log.getLastIndex() + 1;

    // If nextIndex is before the log's first index, follower needs a snapshot
    if (nextIndex < this.log.getFirstIndex()) {
      this.logger.info(
        `Peer ${peerId} is too far behind (nextIndex: ${nextIndex}, firstLogIndex: ${this.log.getFirstIndex()}). Sending snapshot.`,
        { nodeId: this.config.nodeId },
      );
      await this.sendSnapshotToPeer(peerId);
      return;
    }

    const { batchSize, pipelineDepth = 1 } = this.config.network;
    const batches = [this.replicateBatch(peerId, nextIndex, true)];
    if (batchSize) {
      for (
        let start = nextIndex + batchSize;
        start <= this.log.getLastIndex() && batches.length < pipelineDepth;
        start += batchSize
      )
        batches.push(this.replicateBatch(peerId, start, false));
    }
    await Promise.all(batches);
  }

  private async replicateBatch(
    peerId: string,
    nextIndex: number,
    first: boolean,
  ): Promise<void> {
    const term = this.currentTerm;
    const prevLogIndex = nextIndex - 1;
    const prevLogTerm =
      prevLogIndex > 0
        ? (this.log.getEntry(prevLogIndex)?.term ??
          this.latestSnapshotMeta?.lastIncludedTerm ??
          0)
        : 0;

    const batchSize = this.config.network.batchSize;
    const entries = this.log.getEntries(
      nextIndex,
      batchSize ? nextIndex + batchSize : undefined,
    );

    const request: AppendEntriesRequest = {
      term: this.currentTerm,
      leaderId: this.config.nodeId,
      prevLogIndex,
      prevLogTerm,
      entries,
      leaderCommit: this.commitIndex,
    };

    const started = performance.now();
    let received = false;
    try {
      const response = await this.network.sendAppendEntries(peerId, request);
      received = true;
      this.metrics.recordReplication(performance.now() - started, false);

      if (response.term > this.currentTerm) {
        await this.becomeFollower(response.term);
        return;
      }

      if (this.state !== RaftState.LEADER || this.currentTerm !== term) return;
      if (response.term !== term) return;
      if (this.config.checkQuorum) this.contacts.set(peerId, started);
      if (response.success) {
        if (
          response.lastLogIndex !== prevLogIndex + entries.length ||
          response.lastLogIndex < (this.matchIndex.get(peerId) ?? 0)
        )
          return;
        this.nextIndex.set(peerId, response.lastLogIndex + 1);
        this.matchIndex.set(peerId, response.lastLogIndex);

        // Leader advances its own commit index based on matchIndex from all (relevant) followers
        await this.advanceCommitIndex();
      } else if (
        first &&
        (this.nextIndex.get(peerId) ?? nextIndex) === nextIndex
      ) {
        this.nextIndex.set(peerId, this.log.retryIndex(nextIndex, response));
        // If it falls behind the first log index, the next attempt will send a snapshot.
        this.logger.info(
          `Log replication failed for peer ${peerId}, nextIndex decremented to ${this.nextIndex.get(peerId)}. Will retry or send snapshot.`,
          { nodeId: this.config.nodeId },
        );
      }
    } catch (error) {
      if (!received)
        this.metrics.recordReplication(performance.now() - started, true);
      this.logger.debug("Failed to replicate log to peer", { peerId, error });
    }
  }

  private async loadPersistedState(): Promise<void> {
    const key = `${this.config.redis.keyPrefix ?? ""}${this.config.nodeId}:state`;
    const data = await this.persistence.get(key);
    this.committedConfiguration = { newPeers: this.config.peers ?? [] };
    if (data === null) return;

    const state = JSON.parse(data);
    const config = state?.activeConfiguration;
    if (
      !state ||
      ![state.currentTerm, state.commitIndex, state.lastApplied].every(
        (value) => Number.isSafeInteger(value) && value >= 0,
      ) ||
      state.lastApplied > state.commitIndex ||
      (state.votedFor !== null &&
        (typeof state.votedFor !== "string" || !state.votedFor)) ||
      (config !== undefined && !validMembership(config))
    ) {
      throw new RaftStorageException("Invalid persisted Raft state");
    }
    this.currentTerm = state.currentTerm;
    this.votedFor = state.votedFor;
    this.commitIndex = state.commitIndex;
    if (config) this.committedConfiguration = config;
  }

  private async persistState(): Promise<void> {
    try {
      const stateKey = `${this.config.redis.keyPrefix ?? ""}${this.config.nodeId}:state`;
      const state = {
        currentTerm: this.currentTerm,
        votedFor: this.votedFor,
        commitIndex: this.commitIndex,
        lastApplied: this.lastApplied,
        activeConfiguration: this.committedConfiguration,
      };

      await this.persistence.set(stateKey, JSON.stringify(state));

      // Also persist to WAL if enabled
      await this.log.persistMetadata(
        this.currentTerm,
        this.votedFor,
        this.commitIndex,
      );
    } catch (error) {
      this.logger.error("Failed to persist state", {
        error,
        nodeId: this.config.nodeId,
      });
      throw new RaftStorageException(`Failed to persist state: ${error}`);
    }
  }

  private async updateMetrics(): Promise<void> {
    const systemMetrics = this.peerDiscovery.getCurrentMetrics();

    const metrics: Partial<RaftMetrics> = {
      currentTerm: this.currentTerm,
      state: this.state,
      votedFor: this.votedFor,
      commitIndex: this.commitIndex,
      lastApplied: this.lastApplied,
      logLength: this.log.getLength(),
      peerCount: this.peerDiscovery.getPeers().length,
      systemMetrics,
    };

    this.metrics.updateMetrics(
      this.config.nodeId,
      this.config.clusterId,
      metrics,
    );

    this.publishEvent(RaftEventType.METRICS_UPDATED, metrics);
  }

  private async maybeCreateSnapshot(): Promise<void> {
    if (this.log.getLength() > this.config.snapshotThreshold!) {
      // Maintenance cannot undo a command already committed and applied.
      await this.createSnapshot().catch(() => {});
    }
  }

  public exportArchive(): Promise<Buffer> {
    const task = this.stateMachineTask.then(async () => {
      if (!this.isRunning())
        throw new RaftValidationException("Archive requires a running node");
      const meta = this.latestSnapshotMeta;
      const baseIndex = meta?.lastIncludedIndex ?? 0;
      const appliedIndex = this.lastApplied;
      const entries = this.log.getEntries(baseIndex + 1, appliedIndex + 1);
      if (entries.length !== appliedIndex - baseIndex)
        throw new RaftStorageException("Incomplete archive history");
      const snapshot = meta
        ? decodeSnapshot(
            await readSnapshotFile(
              meta.filePath,
              this.config.persistence.encryption,
            ),
            baseIndex,
            meta.lastIncludedTerm,
          ).data.toString("base64")
        : null;
      return encodeArchive({
        clusterId: this.config.clusterId,
        baseIndex,
        appliedIndex,
        entries,
        snapshot,
      });
    });
    this.stateMachineTask = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  public async readSnapshot() {
    const meta = this.latestSnapshotMeta;
    if (!meta) return null;
    return {
      index: meta.lastIncludedIndex,
      term: meta.lastIncludedTerm,
      bytes: await readSnapshotFile(
        meta.filePath,
        this.config.persistence.encryption,
      ),
    };
  }

  public createSnapshot(): Promise<void> {
    if (this.snapshotTask) return this.snapshotTask;
    const task = this.stateMachineTask.then(() => this.saveSnapshot());
    this.stateMachineTask = task.catch(() => {});
    this.snapshotTask = task.finally(() => {
      this.snapshotTask = undefined;
    });
    return this.snapshotTask;
  }

  private async saveSnapshot(): Promise<void> {
    const lastIncludedIndex = this.lastApplied;
    if (
      lastIncludedIndex === 0 ||
      lastIncludedIndex <= (this.latestSnapshotMeta?.lastIncludedIndex ?? 0)
    )
      return;
    const lastIncludedTerm =
      this.log.getEntry(lastIncludedIndex)?.term ??
      this.latestSnapshotMeta?.lastIncludedTerm ??
      0;

    try {
      const snapshotData = await this.stateMachine.getSnapshotData();
      const snapshotDir = this.config.persistence.dataDir;
      const snapshotFileName = `snapshot-${lastIncludedTerm}-${lastIncludedIndex}.snap`;
      const snapshotFilePath = path.join(snapshotDir, snapshotFileName);

      // Store the path of the *previous* snapshot before updating latestSnapshotMeta
      const previousSnapshotFilePath = this.latestSnapshotMeta
        ? this.latestSnapshotMeta.filePath
        : null;

      await fs.mkdir(snapshotDir, { recursive: true });
      await stageSnapshot(
        `${snapshotFilePath}.tmp`,
        encodeSnapshot(
          snapshotData,
          this.committedConfiguration,
          lastIncludedIndex,
          lastIncludedTerm,
        ),
        this.config.persistence.snapshotBlockBytes,
        this.config.persistence.encryption,
      );
      await fs.rename(`${snapshotFilePath}.tmp`, snapshotFilePath);

      this.logger.info("Snapshot saved to disk", {
        filePath: snapshotFilePath,
        lastIncludedIndex,
        lastIncludedTerm,
        size: snapshotData.length,
      });

      // The RaftLog's createSnapshot is for WAL integration.
      // Pass metadata (like filePath) instead of the full snapshotData.
      await this.log.createSnapshot(
        lastIncludedIndex,
        lastIncludedTerm,
        snapshotFilePath,
      );

      await this.log.truncateBeforeIndex(lastIncludedIndex + 1);
      this.latestSnapshotMeta = {
        lastIncludedIndex,
        lastIncludedTerm,
        filePath: snapshotFilePath,
      };

      // Clean up the immediately preceding snapshot file created by this node
      if (
        previousSnapshotFilePath &&
        previousSnapshotFilePath !== snapshotFilePath
      ) {
        try {
          await fs.unlink(previousSnapshotFilePath);
          this.logger.info("Successfully deleted previous snapshot file", {
            deletedPath: previousSnapshotFilePath,
          });
        } catch (unlinkError) {
          this.logger.warn("Failed to delete previous snapshot file", {
            path: previousSnapshotFilePath,
            error: unlinkError,
          });
        }
      }

      this.publishEvent(RaftEventType.SNAPSHOT_CREATED, {
        lastIncludedIndex,
        lastIncludedTerm,
        size: snapshotData.length,
      });

      this.logger.info(
        "Snapshot created, log truncated, and snapshot meta updated",
        {
          lastIncludedIndex,
          lastIncludedTerm,
          nodeId: this.config.nodeId,
        },
      );
    } catch (error) {
      this.logger.error("Failed to create and save snapshot", {
        error,
        nodeId: this.config.nodeId,
        lastIncludedIndex,
        lastIncludedTerm,
      });
      throw error;
    }
  }

  private async sendSnapshotToPeer(peerId: string): Promise<void> {
    this.logger.info("Preparing to send snapshot to peer", {
      peerId,
      nodeId: this.config.nodeId,
    });

    if (!this.latestSnapshotMeta) {
      this.logger.error(
        "No snapshot metadata available to send to peer. This may indicate an issue with snapshot creation.",
        {
          peerId,
          nodeId: this.config.nodeId,
        },
      );
      // Attempt to create a snapshot now if one is missing and conditions allow
      // This is a fallback, ideally snapshots are created proactively.
      if (this.state === RaftState.LEADER) {
        this.logger.info(
          "Attempting to create a snapshot on-demand before sending to peer.",
          { peerId },
        );
        await this.createSnapshot();
        if (!this.latestSnapshotMeta) {
          this.logger.error(
            "On-demand snapshot creation failed. Cannot send snapshot.",
            { peerId },
          );
          return;
        }
      } else {
        this.logger.warn("Not a leader, cannot create snapshot on-demand.", {
          peerId,
        });
        return;
      }
    }

    const sendingTerm = this.currentTerm;
    const { lastIncludedIndex, lastIncludedTerm, filePath } =
      this.latestSnapshotMeta;

    try {
      const { data: snapshotData, configuration } = decodeSnapshot(
        await readSnapshotFile(filePath, this.config.persistence.encryption),
        lastIncludedIndex,
        lastIncludedTerm,
      );
      this.logger.info(
        `Read snapshot data from ${filePath} for peer ${peerId}`,
        { size: snapshotData.length },
      );

      const checksum = transferChecksum(
        snapshotData,
        lastIncludedIndex,
        lastIncludedTerm,
        configuration,
      );
      const chunkSize =
        this.config.network.snapshotChunkBytes ??
        Math.max(1, snapshotData.length);
      let offset = 0;
      do {
        if (this.state !== RaftState.LEADER || this.currentTerm !== sendingTerm)
          return;
        const data = snapshotData.subarray(offset, offset + chunkSize);
        const done = offset + data.length === snapshotData.length;
        const request: InstallSnapshotRequest = {
          term: sendingTerm,
          leaderId: this.config.nodeId,
          lastIncludedIndex,
          lastIncludedTerm,
          offset,
          checksum,
          ...(configuration ? { configuration } : {}),
          data,
          done,
        };
        const started = performance.now();
        const response = await this.network.sendInstallSnapshot(
          peerId,
          request,
        );
        if (response.term > this.currentTerm) {
          await this.becomeFollower(response.term);
          return;
        }
        if (
          this.state !== RaftState.LEADER ||
          this.currentTerm !== sendingTerm ||
          response.term !== sendingTerm
        )
          return;
        offset += data.length;
        if (
          !done &&
          request.offset === 0 &&
          response.nextOffset !== undefined &&
          Number.isSafeInteger(response.nextOffset) &&
          response.nextOffset > offset &&
          response.nextOffset < snapshotData.length
        )
          offset = response.nextOffset;
        if (
          (!done || response.nextOffset !== undefined) &&
          response.nextOffset !== offset
        )
          throw new RaftReplicationException(
            "Snapshot chunk was not acknowledged",
          );
        if (this.config.checkQuorum) this.contacts.set(peerId, started);
      } while (offset < snapshotData.length);
      // If successful, update nextIndex and matchIndex for the follower
      this.nextIndex.set(peerId, lastIncludedIndex + 1);
      this.matchIndex.set(peerId, lastIncludedIndex);

      this.logger.info("Successfully sent snapshot to peer", {
        peerId,
        lastIncludedIndex,
        nodeId: this.config.nodeId,
      });
    } catch (error) {
      this.logger.error("Failed to send snapshot to peer", {
        error,
        peerId,
        nodeId: this.config.nodeId,
      });
    }
  }

  public handleInstallSnapshot(
    request: InstallSnapshotRequest,
  ): Promise<InstallSnapshotResponse> {
    const task = this.stateMachineTask.then(() =>
      this.installSnapshot(request),
    );
    this.stateMachineTask = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  private async receiveSnapshotChunk(
    request: InstallSnapshotRequest,
  ): Promise<Buffer | number> {
    const {
      term,
      leaderId,
      lastIncludedIndex,
      lastIncludedTerm,
      configuration,
      offset,
      done,
      data,
    } = request;
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      typeof done !== "boolean" ||
      !Buffer.isBuffer(data) ||
      (!done && !data.length) ||
      !Number.isSafeInteger(lastIncludedIndex) ||
      lastIncludedIndex < 1 ||
      !Number.isSafeInteger(lastIncludedTerm) ||
      lastIncludedTerm < 0 ||
      lastIncludedTerm > term ||
      (configuration !== undefined && !validMembership(configuration))
    )
      throw new RaftValidationException("Invalid snapshot membership or chunk");
    const file = path.join(this.config.persistence.dataDir, "install.part");
    const identity = JSON.stringify([
      leaderId,
      term,
      lastIncludedIndex,
      lastIncludedTerm,
      configuration,
      request.checksum,
    ]);
    const checkpoint = `${file}.offset`;
    const keys = this.config.persistence.encryption;
    const chunk = () =>
      keys ? `${keys.seal(data, `chunk:${identity}:${offset}`)}\n` : data;
    if (offset === 0) {
      this.incomingSnapshot = undefined;
      if (done) return data;
      if (request.checksum) {
        try {
          const saved = await fs.readFile(checkpoint, "utf8");
          const resume = keys
            ? keys.open(saved, "checkpoint").toString("utf8")
            : saved;
          const matches = resume.startsWith(`[${JSON.stringify(identity)},`);
          const length = !matches
            ? 0
            : keys
              ? (await readPartial(file, identity, keys)).length
              : (await fs.stat(file)).size;
          if (
            length >= data.length &&
            resume === JSON.stringify([identity, length])
          ) {
            this.incomingSnapshot = { identity, offset: length };
            return length;
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      await fs.rm(checkpoint, { force: true });
      await fs.writeFile(file, chunk());
    } else {
      if (
        this.incomingSnapshot?.identity !== identity ||
        this.incomingSnapshot.offset !== offset
      )
        throw new RaftValidationException(
          "Unexpected snapshot chunk offset or identity",
        );
      this.incomingSnapshot = undefined;
      await fs.appendFile(file, chunk());
    }
    if (!done) {
      const next = offset + data.length;
      if (request.checksum) {
        const value = JSON.stringify([identity, next]);
        await fs.writeFile(
          checkpoint,
          keys?.seal(Buffer.from(value), "checkpoint") ?? value,
        );
      }
      this.incomingSnapshot = { identity, offset: next };
      return next;
    }
    const result = await readPartial(file, identity, keys);
    await fs.rm(checkpoint, { force: true });
    await fs.unlink(file);
    if (result.length !== offset + data.length)
      throw new RaftStorageException("Incomplete snapshot");
    return result;
  }

  private async installSnapshot(
    request: InstallSnapshotRequest,
  ): Promise<InstallSnapshotResponse> {
    this.checkAdmission(request.leaderId);
    if (request.configuration !== undefined)
      this.checkMembership(request.configuration);
    this.logger.info("Received InstallSnapshot request", {
      nodeId: this.config.nodeId,
      term: this.currentTerm,
      requestTerm: request.term,
      leaderId: request.leaderId,
      lastIncludedIndex: request.lastIncludedIndex,
    });

    if (request.term < this.currentTerm) {
      this.logger.warn("InstallSnapshot request from older term, rejecting", {
        requestTerm: request.term,
        currentTerm: this.currentTerm,
      });
      return { term: this.currentTerm };
    }

    if (request.term > this.currentTerm) {
      this.logger.info(
        "Higher term received in InstallSnapshot, becoming follower",
        {
          newTerm: request.term,
        },
      );
      this.currentTerm = request.term;
      this.votedFor = null; // Clear votedFor when term changes
      await this.persistState(); // Persist new term and cleared votedFor
      await this.becomeFollower(request.term);
    } else {
      // If terms are the same, ensure we are a follower. A leader should not normally receive InstallSnapshot.
      if (this.state !== RaftState.FOLLOWER) {
        this.logger.info(
          "Received InstallSnapshot request while not follower, transitioning to follower",
          { state: this.state },
        );
        await this.becomeFollower(request.term);
      }
    }

    this.lastLeaderContact = Date.now();
    this.startElectionTimer();

    this.lastLeaderId = request.leaderId;
    this.lastLeaderTerm = request.term;

    if (
      request.lastIncludedIndex <= this.lastApplied ||
      request.lastIncludedIndex < this.commitIndex
    )
      return {
        term: this.currentTerm,
        nextOffset: request.offset + request.data.length,
      };
    const snapshotData = await this.receiveSnapshotChunk(request);
    if (typeof snapshotData === "number")
      return { term: this.currentTerm, nextOffset: snapshotData };
    if (request.term === this.currentTerm) {
      if (
        request.checksum !== undefined &&
        request.checksum !==
          transferChecksum(
            snapshotData,
            request.lastIncludedIndex,
            request.lastIncludedTerm,
            request.configuration,
          )
      )
        throw new RaftStorageException("Snapshot transfer checksum mismatch");
      try {
        const snapshotDir = this.config.persistence.dataDir;
        const snapshotFileName = `snapshot-${request.lastIncludedTerm}-${request.lastIncludedIndex}.snap`;
        const snapshotFilePath = path.join(snapshotDir, snapshotFileName);

        await fs.mkdir(snapshotDir, { recursive: true });
        const configuration =
          request.configuration === undefined
            ? this.committedConfiguration
            : request.configuration;
        if (!validMembership(configuration))
          throw new RaftValidationException("Invalid snapshot membership");
        await stageSnapshot(
          `${snapshotFilePath}.tmp`,
          encodeSnapshot(
            snapshotData,
            configuration,
            request.lastIncludedIndex,
            request.lastIncludedTerm,
          ),
          this.config.persistence.snapshotBlockBytes,
          this.config.persistence.encryption,
        );
        if (request.term !== this.currentTerm)
          return { term: this.currentTerm };
        await this.stateMachine.applySnapshot(snapshotData);
        await fs.rename(`${snapshotFilePath}.tmp`, snapshotFilePath);

        this.latestSnapshotMeta = {
          lastIncludedIndex: request.lastIncludedIndex,
          lastIncludedTerm: request.lastIncludedTerm,
          filePath: snapshotFilePath,
        };
        this.logger.info("Snapshot saved to disk from leader", {
          filePath: snapshotFilePath,
        });

        this.committedConfiguration = configuration;
        this.logger.info("Applied snapshot to state machine", {
          lastIncludedIndex: request.lastIncludedIndex,
        });

        this.commitIndex = request.lastIncludedIndex;
        this.lastApplied = request.lastIncludedIndex;

        await this.log.createSnapshot(
          request.lastIncludedIndex,
          request.lastIncludedTerm,
          snapshotFilePath,
        );
        // This call might also clean up older on-disk snapshots
        await this.log.truncateEntriesAfter(
          request.lastIncludedIndex,
          request.lastIncludedTerm,
        );

        this.refreshPendingConfiguration();
        await this.persistState();

        this.logger.info(
          "Successfully installed snapshot, updated state, and persisted",
          {
            lastIncludedIndex: request.lastIncludedIndex,
            lastIncludedTerm: request.lastIncludedTerm,
            nodeId: this.config.nodeId,
          },
        );
      } catch (error) {
        this.logger.error("Failed to save snapshot or apply to state machine", {
          error,
          nodeId: this.config.nodeId,
          lastIncludedIndex: request.lastIncludedIndex,
        });
        throw error;
      }
    }

    return {
      term: this.currentTerm,
      nextOffset: request.offset + request.data.length,
    };
  }

  private async loadLatestSnapshotFromDisk(): Promise<void> {
    const snapshotDir = this.config.persistence.dataDir;
    this.logger.info("Scanning for snapshots on disk", {
      directory: snapshotDir,
    });

    try {
      await fs.mkdir(snapshotDir, { recursive: true }); // Ensure directory exists
      const files = await fs.readdir(snapshotDir);
      const snapshotFiles = files.filter((file) =>
        file.match(/^snapshot-\d+-\d+\.snap$/),
      );

      if (snapshotFiles.length === 0) {
        this.logger.info("No snapshots found on disk.", {
          directory: snapshotDir,
        });
        return;
      }

      let latestSnapshotFile: string | null = null;
      let maxLastIncludedIndex = -1;
      let maxLastIncludedTerm = -1;

      for (const file of snapshotFiles) {
        const parts = file.replace(".snap", "").split("-");
        if (parts.length === 3) {
          const term = parseInt(parts[1]!, 10);
          const index = parseInt(parts[2]!, 10);

          if (index > maxLastIncludedIndex) {
            maxLastIncludedIndex = index;
            maxLastIncludedTerm = term;
            latestSnapshotFile = file;
          } else if (index === maxLastIncludedIndex) {
            if (term > maxLastIncludedTerm) {
              maxLastIncludedTerm = term;
              latestSnapshotFile = file;
            }
          }
        }
      }

      if (latestSnapshotFile) {
        if (maxLastIncludedIndex < this.log.getFirstIndex() - 1)
          throw new RaftStorageException("Snapshot predates compacted history");
        const filePath = path.join(snapshotDir, latestSnapshotFile);
        this.logger.info("Found latest snapshot file", { filePath });
        const { data: snapshotData, configuration } = decodeSnapshot(
          await readSnapshotFile(filePath, this.config.persistence.encryption),
          maxLastIncludedIndex,
          maxLastIncludedTerm,
        );

        await this.stateMachine.applySnapshot(snapshotData);
        if (configuration) this.committedConfiguration = configuration;
        this.logger.info("Applied snapshot from disk to state machine", {
          lastIncludedIndex: maxLastIncludedIndex,
          lastIncludedTerm: maxLastIncludedTerm,
        });

        this.commitIndex = Math.max(this.commitIndex, maxLastIncludedIndex);
        this.lastApplied = maxLastIncludedIndex;
        this.latestSnapshotMeta = {
          lastIncludedIndex: maxLastIncludedIndex,
          lastIncludedTerm: maxLastIncludedTerm,
          filePath,
        };

        // Update RaftLog's understanding of the first index
        // This method (setFirstIndex) needs to be added to RaftLog
        this.log.setFirstIndex(maxLastIncludedIndex + 1, maxLastIncludedTerm);

        await this.persistState(); // Persist updated commitIndex and lastApplied

        this.logger.info(
          "Successfully loaded snapshot from disk and updated node state.",
          {
            lastIncludedIndex: maxLastIncludedIndex,
            lastIncludedTerm: maxLastIncludedTerm,
          },
        );
      } else {
        this.logger.info("No valid snapshot files found after parsing.", {
          directory: snapshotDir,
        });
      }
    } catch (error) {
      this.logger.error("Failed to load snapshot from disk", {
        error,
        directory: snapshotDir,
      });
      throw error;
    }
  }

  private applyCommittedEntries(): Promise<void> {
    const task = this.stateMachineTask.then(() => this.applyEntries());
    this.stateMachineTask = task.catch(() => {});
    return task;
  }

  private async applyEntries(): Promise<void> {
    let appliedSomething = false;
    while (this.lastApplied < this.commitIndex) {
      const entryToApplyIndex = this.lastApplied + 1;
      const entry = this.log.getEntry(entryToApplyIndex);

      if (!entry) {
        this.logger.error(
          "Entry not found in log for applying, though commitIndex was advanced.",
          {
            lastApplied: this.lastApplied,
            commitIndex: this.commitIndex,
            missingIndex: entryToApplyIndex,
          },
        );
        // This indicates a serious issue, potentially a bug in log management or commitIndex advancement.
        break;
      }

      this.logger.debug("Applying entry to state machine / config", {
        index: entry.index,
        type: entry.commandType,
      });
      if (entry.commandType === RaftCommandType.CHANGE_CONFIG) {
        this.applyConfigurationChange(
          entry.commandPayload as ConfigurationChangePayload,
        );
      } else if (entry.commandType === RaftCommandType.APPLICATION) {
        await this.stateMachine.apply(entry.commandPayload as TCommand);
      }
      // NO_OP entries are intentionally not applied to the state machine;
      // they only serve to advance the commit index for previous-term entries.

      this.lastApplied = entry.index;
      this.publishEvent(RaftEventType.LOG_APPLIED, {
        index: entry.index,
        term: entry.term,
        commandType: entry.commandType,
      });
      appliedSomething = true;
    }

    if (appliedSomething) {
      if (this.pendingConfiguration) this.refreshPendingConfiguration();
      await this.persistState();
    }
  }

  private applyConfigurationChange(payload: ConfigurationChangePayload): void {
    this.logger.info("Applying new cluster configuration", {
      payload,
      oldConfig: this.activeConfiguration,
    });

    this.committedConfiguration = structuredClone(payload);
  }

  public async addLearner(id: string): Promise<void> {
    if (this.getPeers().includes(id) || this.getLearners().includes(id))
      throw new RaftValidationException("Member already exists");
    await this.updateLearners([...this.getLearners(), id]);
  }

  public async removeLearner(id: string): Promise<void> {
    if (!this.getLearners().includes(id))
      throw new RaftValidationException("Unknown learner");
    await this.updateLearners(this.getLearners().filter((peer) => peer !== id));
  }

  private async updateLearners(learners: string[]): Promise<void> {
    const payload = { newPeers: this.getPeers(), learners };
    this.checkMembership(payload);
    if (
      this.draining ||
      this.state !== RaftState.LEADER ||
      !validMembership(payload)
    )
      throw new RaftValidationException(
        "A leader and valid learners are required",
      );
    if (
      this.changingMembership ||
      this.pendingConfiguration ||
      this.committedConfiguration.oldPeers
    )
      throw new RaftValidationException(
        "A membership change is already in progress.",
      );
    for (const id of learners) {
      if (!this.getLearners().includes(id)) {
        this.matchIndex.delete(id);
        this.nextIndex.set(id, 1);
      }
    }
    this.changingMembership = true;
    const term = this.currentTerm;
    try {
      const index = await this.log.appendEntry(
        term,
        RaftCommandType.CHANGE_CONFIG,
        payload,
      );
      this.refreshPendingConfiguration();
      if (this.state !== RaftState.LEADER || this.currentTerm !== term)
        throw new RaftException("Lost leadership during learner change");
      this.matchIndex.set(this.config.nodeId, index);
      await this.replicateLogToFollowers();
      await this.waitForLogEntryCommitment(index, 30000);
    } finally {
      this.changingMembership = false;
    }
  }

  public async promoteLearner(id: string): Promise<void> {
    if (this.state !== RaftState.LEADER || !this.getLearners().includes(id))
      throw new RaftValidationException(
        "Promotion requires a leader and a registered learner",
      );
    const term = this.currentTerm;
    const index = this.log.getLastIndex();
    const configuration = this.activeConfiguration;
    if (!this.canContact(id) || (this.matchIndex.get(id) ?? 0) < index)
      throw new RaftValidationException("Learner has not caught up");
    const reply = await this.network.sendAppendEntries(id, {
      term,
      leaderId: this.config.nodeId,
      prevLogIndex: index,
      prevLogTerm: this.log.getLastTerm(),
      entries: [],
      leaderCommit: this.commitIndex,
    });
    if (reply.term > this.currentTerm) await this.becomeFollower(reply.term);
    if (
      !reply.success ||
      reply.term !== term ||
      reply.lastLogIndex !== index ||
      this.currentTerm !== term ||
      this.activeConfiguration !== configuration ||
      this.log.getLastIndex() !== index
    )
      throw new RaftReplicationException(
        "Learner promotion requires a fresh log match",
      );
    await this.changeVoters([...this.getPeers(), id], id);
  }

  public async changeClusterConfiguration(newPeerIds: string[]): Promise<void> {
    await this.changeVoters(newPeerIds);
  }

  private async changeVoters(
    newPeerIds: string[],
    promoted?: string,
  ): Promise<void> {
    if (this.state !== RaftState.LEADER) {
      throw new RaftValidationException(
        "Cluster configuration changes can only be initiated by the leader.",
      );
    }

    if (
      this.draining ||
      this.changingMembership ||
      this.pendingConfiguration ||
      !this.activeConfiguration.newPeers ||
      this.activeConfiguration.oldPeers
    ) {
      // oldPeers being set means we are already in a joint configuration.
      throw new RaftValidationException(
        "A membership change is already in progress.",
      );
    }

    this.logger.info(
      "Initiating cluster configuration change (Phase 1: Proposing Joint Configuration)",
      {
        currentNodeId: this.config.nodeId,
        currentPeers: this.activeConfiguration.newPeers,
        targetNewPeers: newPeerIds,
      },
    );

    const cOld = this.activeConfiguration.newPeers;
    const cNew = Array.from(new Set([...newPeerIds, this.config.nodeId])); // Ensure leader is part of C_new

    this.checkMembership({ newPeers: cNew });
    if (!validMembership({ newPeers: cNew })) {
      throw new RaftValidationException("Invalid peer list");
    }
    const learners = this.getLearners().filter((id) => id !== promoted);
    if (learners.some((id) => cNew.includes(id)))
      throw new RaftValidationException(
        "Cannot add a learner directly as a voter",
      );
    const jointConfigPayload: ConfigurationChangePayload = {
      ...(learners.length ? { learners } : {}),
      oldPeers: cOld,
      newPeers: cNew,
    };

    this.changingMembership = true;
    try {
      const jointConfigLogIndex = await this.log.appendEntry(
        this.currentTerm,
        RaftCommandType.CHANGE_CONFIG,
        jointConfigPayload,
      );
      this.logger.info(
        "Appended C_old,new (joint) configuration entry to log",
        { index: jointConfigLogIndex, payload: jointConfigPayload },
      );

      // Replicate this entry.
      // The leader itself "stores" the entry by appending it.
      this.pendingConfiguration = jointConfigPayload;
      await this.persistState();
      this.matchIndex.set(this.config.nodeId, jointConfigLogIndex);
      this.nextIndex.set(this.config.nodeId, jointConfigLogIndex + 1);

      await this.replicateLogToFollowers(); // Replicate the new C_joint entry

      // Wait for C_joint to be committed.
      // This requires majorities in C_old AND C_new.
      // This is a more robust wait: leader waits for the entry to be committed (which implies it's also applied by the leader)
      await this.waitForLogEntryCommitment(jointConfigLogIndex, 30000); // Wait for 30 seconds max for C_joint
      this.logger.info(
        "C_old,new (joint) configuration committed and applied by leader.",
        { index: jointConfigLogIndex, activeConfig: this.activeConfiguration },
      );

      // Phase 2: Propose C_new (final configuration)
      // Ensure we are still leader and the active config is indeed the joint one.
      if (this.state !== RaftState.LEADER) {
        this.logger.warn(
          "Lost leadership before proposing C_new. Aborting configuration change.",
          { originalTargetPeers: newPeerIds },
        );
        throw new RaftException("Lost leadership during configuration change.");
      }

      if (
        !this.activeConfiguration.oldPeers ||
        !(this.activeConfiguration.oldPeers as Array<string>).every(
          (p: string) => cOld.includes(p),
        ) ||
        !this.activeConfiguration.newPeers.every((p) => cNew.includes(p))
      ) {
        this.logger.error(
          "Internal state error: Active configuration is not the expected joint configuration.",
          {
            expectedJoint: jointConfigPayload,
            actualActive: this.activeConfiguration,
          },
        );
        throw new RaftException(
          "Configuration state error during joint consensus.",
        );
      }

      await this.finishMembershipChange(cOld, cNew);
    } catch (error) {
      this.logger.error("Failed cluster configuration change process", {
        error,
      });
      throw error;
    } finally {
      this.changingMembership = false;
    }
  }

  private async finishMembershipChange(
    cOld: string[],
    cNew: string[],
  ): Promise<void> {
    const term = this.currentTerm;
    this.logger.info(
      "Initiating cluster configuration change (Phase 2: Proposing Final C_new Configuration)",
      { newPeers: cNew },
    );
    const learners = this.getLearners();
    const newConfigPayload: ConfigurationChangePayload = {
      ...(learners.length ? { learners } : {}),
      newPeers: cNew, // cNew was the newPeers list from the joint config
    };

    const newConfigLogIndex = await this.log.appendEntry(
      this.currentTerm,
      RaftCommandType.CHANGE_CONFIG,
      newConfigPayload,
    );
    this.logger.info("Appended C_new (final) configuration entry to log", {
      index: newConfigLogIndex,
      payload: newConfigPayload,
    });

    if (this.currentTerm !== term || this.state !== RaftState.LEADER) {
      this.refreshPendingConfiguration();
      throw new RaftException("Lost leadership during configuration change.");
    }
    this.pendingConfiguration = newConfigPayload;
    this.matchIndex.set(this.config.nodeId, newConfigLogIndex);
    this.nextIndex.set(this.config.nodeId, newConfigLogIndex + 1);

    await this.replicateLogToFollowers(); // Replicate the C_new entry

    await this.waitForLogEntryCommitment(newConfigLogIndex, 30000); // Wait for 30 seconds max for C_new
    this.logger.info(
      "C_new (final) configuration committed and applied by leader.",
      { index: newConfigLogIndex, activeConfig: this.activeConfiguration },
    );

    // Give removed members the final commit before ending replication to them.
    await Promise.all(
      cOld
        .filter((peer) => !cNew.includes(peer))
        .map((peer) => this.replicateLogToPeer(peer)),
    );

    this.logger.info(
      "Cluster configuration change to C_new completed successfully on leader.",
      { finalConfiguration: this.activeConfiguration.newPeers },
    );
    if (!cNew.includes(this.config.nodeId) && this.currentTerm === term)
      await this.becomeFollower();
  }

  // Robust wait for a specific log entry to be committed.
  private async waitForLogEntryCommitment(
    logIndex: number,
    timeoutMs: number,
  ): Promise<void> {
    const startTime = Date.now();
    return new Promise((resolve, reject) => {
      const checkCommit = () => {
        if (this.lastApplied >= logIndex) {
          // Once committed, the leader should also apply it, which updates activeConfiguration.
          // We might need a slight delay or check for application if the next step depends on activeConfiguration being updated.
          // For now, resolving on commitIndex is the primary goal.
          resolve();
        } else if (!this.listenerActive || this.state !== RaftState.LEADER) {
          reject(
            new RaftException(
              "Lost leadership or changed state while waiting for log entry commitment.",
            ),
          );
        } else if (Date.now() - startTime > timeoutMs) {
          reject(
            new RaftException(
              `Timeout waiting for log entry ${logIndex} to be committed.`,
            ),
          );
        } else {
          setTimeout(checkCommit, 50 + Math.random() * 50); // Check every 50-100ms
        }
      };
      checkCommit();
    });
  }

  private async advanceCommitIndex(): Promise<void> {
    if (this.state !== RaftState.LEADER) return;
    let committed = this.commitIndex;
    for (
      let index = this.log.getLastIndex();
      index > this.commitIndex;
      index--
    ) {
      if (this.log.getEntry(index)?.term !== this.currentTerm) continue;
      const acknowledgements = new Set(
        this.getPeers().filter(
          (peer) => (this.matchIndex.get(peer) ?? 0) >= index,
        ),
      );
      if (this.hasQuorum(acknowledgements)) {
        committed = index;
        break;
      }
    }
    if (committed > this.commitIndex) {
      this.commitIndex = committed;
      await this.applyCommittedEntries();
    }
  }

  public async transferLeadership(targetPeerId: string): Promise<void> {
    if (this.state !== RaftState.LEADER || !this.listenerActive) {
      throw new RaftValidationException(
        "Leadership transfer can only be initiated by the leader.",
      );
    }
    if (
      targetPeerId === this.config.nodeId ||
      !this.getPeers().includes(targetPeerId)
    ) {
      throw new RaftValidationException(
        "Leadership transfer requires another voting member.",
      );
    }
    if (this.leadershipTransferInProgress)
      throw new RaftValidationException(
        "Leadership transfer is already in progress",
      );
    this.leadershipTransferInProgress = true;
    const term = this.currentTerm;
    const timeout = Math.max(
      2000,
      this.config.network.requestTimeout,
      this.config.electionTimeout[1] * 2,
    );
    try {
      const catchupDeadline = Date.now() + timeout;
      while (
        (this.matchIndex.get(targetPeerId) ?? 0) < this.log.getLastIndex()
      ) {
        if (
          !this.listenerActive ||
          this.state !== RaftState.LEADER ||
          Date.now() >= catchupDeadline
        ) {
          throw new RaftReplicationException(
            `Failed to bring peer ${targetPeerId} up-to-date`,
          );
        }
        await this.replicateLogToPeer(targetPeerId);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (this.config.leaderLeaseMs) {
        this.confirmedRead = undefined;
        await new Promise((resolve) =>
          setTimeout(resolve, 2 * this.config.leaderLeaseMs!),
        );
        if (this.state !== RaftState.LEADER || this.currentTerm !== term)
          throw new RaftReplicationException("Lost leadership before handover");
      }
      await this.network.sendTimeoutNowRequest(targetPeerId, {
        term,
        leaderId: this.config.nodeId,
      });
      const electionDeadline = Date.now() + timeout;
      while (Date.now() < electionDeadline && this.listenerActive) {
        if (
          this.lastLeaderId === targetPeerId &&
          this.currentTerm > term &&
          this.getState() === RaftState.FOLLOWER
        )
          return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new RaftReplicationException(
        `Leadership transfer to ${targetPeerId} was not confirmed`,
      );
    } finally {
      this.leadershipTransferInProgress = false;
    }
  }

  public async handleTimeoutNowRequest(
    request: TimeoutNowRequest,
  ): Promise<void> {
    this.checkAdmission(request.leaderId);
    this.logger.info("Received TimeoutNowRequest", {
      nodeId: this.config.nodeId,
      from: request.leaderId,
      requestTerm: request.term,
    });

    if (request.term < this.currentTerm) {
      this.logger.warn("Ignoring TimeoutNowRequest from an old term", {
        requestTerm: request.term,
        currentTerm: this.currentTerm,
      });
      return; // Do not send a response, as per Raft paper for RPCs with stale terms.
    }

    if (request.term > this.currentTerm) {
      this.logger.info(
        "Received TimeoutNowRequest from a higher term leader. Becoming follower.",
        { newTerm: request.term },
      );
      await this.becomeFollower(request.term);
      // Even if we become follower, if we are the target, we should still try to start an election for request.term + 1
      // However, the typical leadership transfer implies the target is in the same term or currentTerm+1.
      // If leader has much higher term, we just follow.
      // The standard TimeoutNow implies the target should start an election for *its* next term.
    }

    // At this point, request.term >= this.currentTerm.
    // If request.term > this.currentTerm, we've updated our term and become follower.
    // The leader is asking us to start an election *now*.

    this.logger.info(
      `Proceeding to start an election immediately due to TimeoutNowRequest from ${request.leaderId}.`,
      { currentTerm: this.currentTerm },
    );

    // We must campaign for a term higher than the term in the TimeoutNowRequest,
    // or higher than our currentTerm if it was already higher.
    // The `startElection` method will handle incrementing the term to `this.currentTerm + 1`.
    // If `request.term` was higher, `becomeFollower` would have updated `this.currentTerm`.
    // So `this.currentTerm + 1` should be the correct campaign term.
    // No, `startElection` expects to be called when the election timer fires for currentTerm.
    // If triggered by TimeoutNow, it needs to campaign for at least `request.term` if it's leader, or `request.term + 1`.
    // The candidate always increments its term.
    // If request.term == this.currentTerm, then this node should campaign for this.currentTerm + 1.
    // If request.term > this.currentTerm, this node became follower at request.term, then should campaign for request.term + 1.
    // So, effectively, it's always this.currentTerm (which might have just been updated) + 1.
    // The `startElection` method handles this `this.currentTerm + 1` logic via `prospectiveTerm`.

    // Clear existing election timer as we are starting one now.
    this.clearElectionTimer();
    // Directly call startElection, bypassing Pre-Vote.
    // The startElection method handles term increment.
    void this.startElection(true); // Pass true to bypass Pre-Vote
  }

  public async handlePreVoteRequest(
    request: PreVoteRequest,
  ): Promise<PreVoteResponse> {
    this.checkAdmission(request.candidateId);
    if (
      !this.getPeers().includes(this.config.nodeId) ||
      this.getLearners().includes(request.candidateId)
    )
      return { term: this.currentTerm, voteGranted: false };
    this.logger.debug("Handling PreVoteRequest", {
      nodeId: this.config.nodeId,
      request,
    });

    if (
      performance.now() < this.votesBlockedUntil ||
      this.state === RaftState.LEADER ||
      Date.now() - this.lastLeaderContact < this.config.electionTimeout[0]
    ) {
      return { term: this.currentTerm, voteGranted: false };
    }

    // Reply false if candidate's term is less than current term.
    // This is a strict check: pre-vote is for a *future* term.
    if (request.term < this.currentTerm) {
      this.logger.info(
        "Rejecting PreVote: Candidate term lower than current term.",
        { candidateTerm: request.term, currentTerm: this.currentTerm },
      );
      return { term: this.currentTerm, voteGranted: false };
    }

    // If candidate's term is equal to current term, it means they haven't incremented yet for pre-vote.
    // Or, if this node has a higher term already, the candidate would not win.
    // Pre-vote implies candidate *will* increment term if pre-vote succeeds.
    // So, a pre-vote request.term should ideally be currentTerm + 1 from candidate's perspective.
    // We grant pre-vote if their term is strictly greater OR if their log is more up-to-date in the same term they are campaigning for.
    // However, the most common rule is: grant pre-vote if candidate's term > currentTerm AND log is up-to-date.
    // Let's use the stricter interpretation: candidate's *prospective* term must be > currentTerm.
    if (request.term <= this.currentTerm) {
      this.logger.info(
        "Rejecting PreVote: Candidate prospective term not greater than current term.",
        { candidateTerm: request.term, currentTerm: this.currentTerm },
      );
      return { term: this.currentTerm, voteGranted: false };
    }

    // Pre-votes are advisory and non-binding — they do NOT affect real voting.
    // Unlike real votes, pre-votes should be freely grantable to any candidate
    // with an up-to-date log. Restricting pre-votes to one candidate per term
    // causes election deadlocks when multiple candidates compete.

    // Check if candidate's log is at least as up-to-date as receiver's log.
    const localLastLogTerm = this.log.getLastTerm();
    const localLastLogIndex = this.log.getLastIndex();

    const logIsOk =
      request.lastLogTerm > localLastLogTerm ||
      (request.lastLogTerm === localLastLogTerm &&
        request.lastLogIndex >= localLastLogIndex);

    if (!logIsOk) {
      this.logger.info(
        "Rejecting PreVote: Candidate log is not as up-to-date.",
        {
          candidateLastLogTerm: request.lastLogTerm,
          candidateLastLogIndex: request.lastLogIndex,
          localLastLogTerm,
          localLastLogIndex,
        },
      );
      return { term: this.currentTerm, voteGranted: false };
    }

    // Importantly, DO NOT change this.currentTerm or this.votedFor.
    this.logger.info("Granting PreVote.", {
      candidateId: request.candidateId,
      candidateTerm: request.term,
    });
    return { term: this.currentTerm, voteGranted: true };
  }

  private startRedisMessageListener(): void {
    const queueKey = `raft:cluster:${this.config.clusterId}:queue:${this.config.nodeId}`;
    this.listenerActive = true;

    // Create a separate Redis connection for blocking operations
    this.redisListener = new Redis({
      host: this.config.redis.host,
      port: this.config.redis.port,
      db: this.config.redis.db || 0,
      password: this.config.redis.password,
    });

    this.logger.info(
      "Starting Redis message listener with separate connection",
      {
        nodeId: this.config.nodeId,
        queueKey,
      },
    );

    // Start listening for messages in a separate async context
    this.messageLoop = this.processRedisMessages(
      queueKey,
      this.redisListener,
    ).catch((error) => {
      this.logger.error("Redis message listener error", {
        error,
        nodeId: this.config.nodeId,
      });
    });
  }

  private async processRedisMessages(
    queueKey: string,
    listener: Redis,
  ): Promise<void> {
    this.logger.info("Started processing Redis messages", {
      nodeId: this.config.nodeId,
      queueKey,
    });

    while (this.listenerActive && this.redisListener === listener) {
      try {
        // Block for messages with 1 second timeout using dedicated connection
        const result = await listener.brpop(queueKey, 1);

        if (result) {
          const message = JSON.parse(result[1], (_key, value) =>
            value?.type === "Buffer" && Array.isArray(value.data)
              ? Buffer.from(value.data)
              : value,
          );
          this.logger.info("Received message from queue", {
            nodeId: this.config.nodeId,
            from: message.from,
            type: message.type,
            requestId: message.requestId,
          });
          await this.handleRedisMessage(message);
        }
      } catch (error) {
        if (this.listenerActive) {
          this.logger.error("Error processing Redis messages", {
            error,
            nodeId: this.config.nodeId,
          });
          // Wait a bit before retrying to avoid busy loop
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    }

    this.logger.info("Stopped processing Redis messages", {
      nodeId: this.config.nodeId,
    });

    // Clean up listener connection
    listener.disconnect();
    if (this.redisListener === listener) this.redisListener = undefined;
  }

  private async dispatchRequest(message: RaftRequest): Promise<RaftReply> {
    this.checkAdmission(message.from);
    if (
      this.admitted &&
      message.from !==
        (message.type === MessageType.VOTE_REQUEST ||
        message.type === MessageType.PRE_VOTE_REQUEST
          ? message.payload.candidateId
          : message.payload.leaderId)
    )
      throw new RaftValidationException("RPC sender mismatch");
    const version = negotiate(
      this.config.protocolVersions,
      message.protocolVersions,
    );
    const rpcId = version === 2 ? message.rpcId : undefined;
    if (
      version === 2 &&
      (typeof rpcId !== "string" || !rpcId || rpcId.length > 128)
    )
      throw new RaftValidationException("Missing RPC correlation ID");
    const result = await traceRpc(
      this.config,
      message.from,
      message.type,
      message,
      () => this.processRequest(message),
    );
    return rpcId ? { ...result, protocolVersion: version, rpcId } : result;
  }

  private async processRequest(message: RaftRequest): Promise<RaftReply> {
    const { type, payload } = message;
    if (!Number.isSafeInteger(payload?.term) || payload.term < 0)
      throw new RaftValidationException("Invalid RPC term");
    switch (type) {
      case MessageType.VOTE_REQUEST:
        return this.handleVoteRequest(payload);
      case MessageType.APPEND_ENTRIES:
        return this.handleAppendEntries(payload);
      case MessageType.PRE_VOTE_REQUEST:
        return this.handlePreVoteRequest(payload);
      case MessageType.INSTALL_SNAPSHOT:
        return this.handleInstallSnapshot(payload);
      case MessageType.TIMEOUT_NOW_REQUEST:
        await this.handleTimeoutNowRequest(payload);
        return { term: this.currentTerm };
      default:
        throw new RaftValidationException("Unknown RPC type");
    }
  }

  private async handleRedisMessage(message: any): Promise<void> {
    // Don't process messages if the node is stopping
    if (!this.listenerActive) {
      this.logger.debug("Ignoring message - node is stopping", {
        nodeId: this.config.nodeId,
        messageType: message.type,
      });
      return;
    }

    try {
      const { type, requestId, from } = message;
      const responseKey = `raft:cluster:${this.config.clusterId}:responses:${from}:${requestId}`;

      this.logger.debug("Processing Redis message", {
        nodeId: this.config.nodeId,
        from,
        type,
        requestId,
      });

      const response = await this.dispatchRequest(message);

      // Send response back
      try {
        await this.storage.lpush(
          responseKey,
          JSON.stringify({
            from: this.config.nodeId,
            to: from,
            requestId,
            payload: response,
            timestamp: Date.now(),
          }),
        );
        await this.storage.expire(responseKey, 30);

        this.logger.info("Sent Redis response", {
          nodeId: this.config.nodeId,
          to: from,
          type,
          requestId,
          responseKey,
          response,
        });
      } catch (respError) {
        this.logger.error("Failed to send Redis response", {
          error: respError,
          nodeId: this.config.nodeId,
          to: from,
          type,
          requestId,
          responseKey,
        });
        throw respError;
      }
    } catch (error) {
      this.logger.error("Error handling Redis message", {
        error,
        message,
        nodeId: this.config.nodeId,
      });
    }
  }

  public async handleVoteRequest(request: VoteRequest): Promise<VoteResponse> {
    this.checkAdmission(request.candidateId);
    this.logger.debug("Handling VoteRequest", {
      nodeId: this.config.nodeId,
      request,
    });

    // Calculate voter weight for this node
    const voterWeight = this.weightCalculator.calculateWeight(
      this.config.nodeId,
    );

    if (
      !this.getPeers().includes(this.config.nodeId) ||
      this.getLearners().includes(request.candidateId)
    )
      return { term: this.currentTerm, voteGranted: false, voterWeight };

    // If candidate's term < currentTerm, reply false
    if (request.term < this.currentTerm) {
      this.logger.info(
        "Rejecting vote: Candidate term lower than current term",
        {
          candidateTerm: request.term,
          currentTerm: this.currentTerm,
        },
      );
      return { term: this.currentTerm, voteGranted: false, voterWeight };
    }

    // If candidate's term > currentTerm, update currentTerm and become follower
    if (request.term > this.currentTerm) {
      this.logger.info(
        "Received vote request from higher term, becoming follower",
        {
          newTerm: request.term,
          oldTerm: this.currentTerm,
        },
      );
      await this.becomeFollower(request.term);
    }

    // Check if we already voted for someone else in this term
    if (this.votedFor !== null && this.votedFor !== request.candidateId) {
      this.logger.info("Rejecting vote: Already voted for another candidate", {
        votedFor: this.votedFor,
        candidateId: request.candidateId,
      });
      return { term: this.currentTerm, voteGranted: false, voterWeight };
    }

    // Check if we already voted for this candidate in this term (prevent duplicate votes)
    if (this.votedFor === request.candidateId) {
      this.logger.debug(
        "Already voted for this candidate, returning granted vote",
        {
          candidateId: request.candidateId,
          term: this.currentTerm,
        },
      );
      return { term: this.currentTerm, voteGranted: true, voterWeight };
    }

    // Check if candidate's log is at least as up-to-date as receiver's log
    const localLastLogTerm = this.log.getLastTerm();
    const localLastLogIndex = this.log.getLastIndex();

    const logIsOk =
      request.lastLogTerm > localLastLogTerm ||
      (request.lastLogTerm === localLastLogTerm &&
        request.lastLogIndex >= localLastLogIndex);

    if (!logIsOk) {
      this.logger.info("Rejecting vote: Candidate log is not as up-to-date", {
        candidateLastLogTerm: request.lastLogTerm,
        candidateLastLogIndex: request.lastLogIndex,
        localLastLogTerm,
        localLastLogIndex,
      });
      return { term: this.currentTerm, voteGranted: false, voterWeight };
    }

    if (
      performance.now() < this.votesBlockedUntil ||
      request.term !== this.currentTerm
    )
      return { term: this.currentTerm, voteGranted: false, voterWeight };
    // Grant vote
    this.votedFor = request.candidateId;
    await this.persistState();
    this.startElectionTimer(); // Reset election timer when granting vote

    this.logger.info("Granting vote", {
      candidateId: request.candidateId,
      term: this.currentTerm,
    });

    return { term: this.currentTerm, voteGranted: true, voterWeight };
  }

  public async handleAppendEntries(
    request: AppendEntriesRequest,
  ): Promise<AppendEntriesResponse> {
    this.checkAdmission(request.leaderId);
    if (this.admitted)
      for (const entry of request.entries)
        if (entry.commandType === RaftCommandType.CHANGE_CONFIG)
          this.checkMembership(entry.commandPayload);
    this.logger.debug("Handling AppendEntriesRequest", {
      nodeId: this.config.nodeId,
      request: {
        term: request.term,
        leaderId: request.leaderId,
        prevLogIndex: request.prevLogIndex,
        prevLogTerm: request.prevLogTerm,
        entriesCount: request.entries.length,
        leaderCommit: request.leaderCommit,
      },
    });

    // If leader's term < currentTerm, reply false
    if (request.term < this.currentTerm) {
      this.logger.info(
        "Rejecting AppendEntries: Leader term lower than current term",
        {
          leaderTerm: request.term,
          currentTerm: this.currentTerm,
        },
      );
      return {
        term: this.currentTerm,
        success: false,
        lastLogIndex: this.log.getLastIndex(),
      };
    }

    this.lastLeaderContact = Date.now();
    this.lastLeaderId = request.leaderId;
    this.lastLeaderTerm = request.term;

    // If leader's term >= currentTerm, recognize leader and become follower
    if (request.term >= this.currentTerm) {
      if (
        request.term > this.currentTerm ||
        this.state !== RaftState.FOLLOWER
      ) {
        this.logger.info(
          "Received AppendEntries from valid leader, becoming follower",
          {
            newTerm: request.term,
            leaderId: request.leaderId,
          },
        );
        await this.becomeFollower(request.term);
      }
    }

    const task = this.stateMachineTask.then(() =>
      this.appendFromLeader(request),
    );
    this.stateMachineTask = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  private async appendFromLeader(
    request: AppendEntriesRequest,
  ): Promise<AppendEntriesResponse> {
    const reject = () => ({
      term: this.currentTerm,
      success: false,
      lastLogIndex: this.log.getLastIndex(),
    });
    const stale = () =>
      request.term !== this.currentTerm || this.state !== RaftState.FOLLOWER;
    if (stale()) return reject();
    this.startElectionTimer();
    for (const entry of request.entries) {
      if (
        entry.commandType === RaftCommandType.CHANGE_CONFIG &&
        !validMembership(entry.commandPayload)
      )
        return reject();
      if (entry.index > this.commitIndex) continue;
      if (this.log.getEntry(entry.index)?.term !== entry.term) return reject();
    }

    // Check if log contains an entry at prevLogIndex with prevLogTerm
    // prevLogIndex > 0 means there's a previous entry to validate;
    // prevLogIndex <= 0 means entries start from the very beginning (no validation needed)
    if (request.prevLogIndex > 0) {
      const prevEntry = this.log.getEntry(request.prevLogIndex);
      const previousTerm =
        prevEntry?.term ??
        (this.latestSnapshotMeta?.lastIncludedIndex === request.prevLogIndex
          ? this.latestSnapshotMeta.lastIncludedTerm
          : undefined);
      if (previousTerm !== request.prevLogTerm) {
        this.logger.info("Rejecting AppendEntries: Log inconsistency", {
          prevLogIndex: request.prevLogIndex,
          prevLogTerm: request.prevLogTerm,
          actualEntry: prevEntry,
        });
        if (previousTerm === undefined)
          return { ...reject(), conflictIndex: this.log.getLastIndex() + 1 };
        let conflictIndex = request.prevLogIndex;
        while (
          conflictIndex > this.log.getFirstIndex() &&
          this.log.getEntry(conflictIndex - 1)?.term === previousTerm
        )
          conflictIndex--;
        return { ...reject(), conflictIndex, conflictTerm: previousTerm };
      }
    }

    // Append new entries - the appendEntries method handles conflicts internally
    if (request.entries.length > 0) {
      await this.log.appendEntries(
        request.entries as LogEntry<TCommand>[],
        request.prevLogIndex,
        request.prevLogTerm,
      );
      this.refreshPendingConfiguration();
      if (stale()) return reject();
      this.logger.info("Appended new entries to log", {
        count: request.entries.length,
        lastIndex: this.log.getLastIndex(),
      });
    }

    // Only advance through the prefix matched by this request.
    const newCommitIndex = Math.min(
      request.leaderCommit,
      request.prevLogIndex + request.entries.length,
    );
    if (newCommitIndex > this.commitIndex) {
      this.logger.info("Updating commit index", {
        oldCommitIndex: this.commitIndex,
        newCommitIndex,
      });
      this.commitIndex = newCommitIndex;
      await this.applyEntries();
      if (stale()) return reject();
    }

    const grant =
      request.leaseMs &&
      request.leaseMs === this.config.leaderLeaseMs &&
      this.getPeers().includes(this.config.nodeId);
    if (grant)
      this.votesBlockedUntil = Math.max(
        this.votesBlockedUntil,
        performance.now() + 2 * request.leaseMs!,
      );
    return {
      ...(grant ? { leaseGranted: true } : {}),
      term: this.currentTerm,
      success: true,
      lastLogIndex: request.prevLogIndex + request.entries.length,
    };
  }
}
