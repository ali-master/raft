import type { RaftTransport } from "./transport";
import type { RaftStorage } from "./storage";
import type { LogLevel } from "../constants";

import type { Tracer } from "@opentelemetry/api";

export interface RaftConfiguration {
  protocolVersions?: readonly (1 | 2)[];
  tracer?: Tracer;
  nodeId: string;
  clusterId: string;
  httpHost: string;
  httpPort: number;
  electionTimeout: [number, number]; // [min, max] in ms
  heartbeatInterval: number;
  checkQuorum?: boolean;
  leaderLeaseMs?: number;
  electionPriority?: number;
  maxLogEntries?: number;
  snapshotThreshold?: number;
  peers?: string[];
  admittedNodes?: readonly string[];
  redis: RedisConfig;
  storage?: RaftStorage;
  transport?: RaftTransport;
  peerDiscovery?: PeerDiscoveryConfig;
  voting: VotingConfig;
  retry?: RetryConfig;
  circuitBreaker?: CircuitBreakerConfig;
  metrics: MetricsConfig;
  logging: LoggingConfig;
  network: NetworkConfig;
  persistence: PersistenceConfig;
  adaptiveConsensus?: AdaptiveConsensusConfig;
}

export interface RedisConfig {
  host: string;
  port: number;
  password?: string;
  db?: number;
  keyPrefix?: string;
  ttl?: number;
}

export interface NetworkConfig {
  regions?: {
    byNode: Record<string, string>;
    timeoutMs: Record<string, number>;
  };
  replicationTimeout?: number;
  batchSize?: number;
  maxPendingEntries?: number;
  pipelineDepth?: number;
  snapshotChunkBytes?: number;
  requestTimeout: number;
  maxRetries: number;
  retryDelay: number;
  circuitBreakerThreshold: number;
  circuitBreakerTimeout: number;
}

export interface PersistenceConfig {
  encryption?: import("../persistence/at-rest").AtRestKeys;
  enableSnapshots: boolean;
  snapshotInterval: number;
  snapshotBlockBytes?: number;
  dataDir: string;
  walEnabled: boolean;
  walCompression?: boolean;
  walSizeLimit: number;
}

export interface PeerDiscoveryConfig {
  registrationInterval: number;
  healthCheckInterval: number;
  peerTimeout: number;
}

export interface VotingConfig {
  /** Fixed cluster-wide weights; every member must use the same mapping. */
  weights?: Record<string, number>;
  enableWeighting: boolean;
  weightMetrics: string[];
  defaultWeight: number;
}

export interface RetryConfig {
  maxAttempts: number;
  backoffFactor: number;
  initialDelay: number;
}

export interface CircuitBreakerConfig {
  timeout: number;
  errorThresholdPercentage: number;
  resetTimeout: number;
}

export interface MetricsConfig {
  enablePrometheus: boolean;
  enableInternal: boolean;
  collectionInterval: number;
  retentionPeriod?: number;
}

export interface LoggingConfig {
  level: LogLevel;
  redactedFields?: string[];
  enableStructured?: boolean;
  enableConsole?: boolean;
  enableFile?: boolean;
  filePath?: string;
  enableColors?: boolean;
  showTimestamps?: boolean;
  showNodeIds?: boolean;
  pretty?: PrettyLogConfig | boolean;
}

export interface PrettyLogConfig {
  enabled: boolean;
  indent: number;
  showTypes?: boolean;
  maxObjectDepth?: number;
  maxArrayLength?: number;
  sortKeys?: boolean;
  showFunctions?: boolean;
  colorizeJson?: boolean;
}

export interface AdaptiveConsensusConfig {
  enabled: boolean;
  adaptationInterval: number; // How often to adapt (ms)
  latencyThreshold: number; // Network latency threshold (ms)
  throughputThreshold: number; // Operations per second threshold
  learningRate: number; // How aggressively to adapt (0-1)
  minElectionTimeout: number; // Minimum election timeout (ms)
  maxElectionTimeout: number; // Maximum election timeout (ms)
  minHeartbeatInterval: number; // Minimum heartbeat interval (ms)
  maxHeartbeatInterval: number; // Maximum heartbeat interval (ms)
  networkQualityWeight: number; // Weight for network quality factor (0-1)
  throughputWeight: number; // Weight for throughput factor (0-1)
  stabilityWeight: number; // Weight for cluster stability factor (0-1)
}
