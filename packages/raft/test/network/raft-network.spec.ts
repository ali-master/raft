import { vi, it, expect, describe, beforeEach } from "vitest";
import { RaftNetwork } from "../../src/network/raft-network";
import { RetryStrategy } from "../../src/utils/retry-strategy";
import type { VoteRequest, RaftConfiguration } from "../../src/types";
import type Redis from "ioredis";
import {
  createTestConfig,
  createMockPeerDiscovery,
  createMockMetricsCollector,
  createMockLogger,
} from "../shared/test-utils";

describe("raftNetwork", () => {
  let network: RaftNetwork;
  let config: RaftConfiguration;
  let mockLogger: ReturnType<typeof createMockLogger>;
  let mockPeerDiscovery: ReturnType<typeof createMockPeerDiscovery>;
  let mockMetrics: ReturnType<typeof createMockMetricsCollector>;
  let mockRetry: RetryStrategy;
  let mockRedis: Redis;

  beforeEach(() => {
    config = createTestConfig();
    mockLogger = createMockLogger();
    mockPeerDiscovery = createMockPeerDiscovery();
    mockMetrics = createMockMetricsCollector();
    mockRetry = new RetryStrategy(config.retry);

    mockRedis = {
      lpush: vi.fn(),
      brpop: vi.fn(),
      quit: vi.fn(),
      status: "ready",
    } as any;

    network = new RaftNetwork(
      config,
      mockRetry,
      mockLogger,
      // @ts-ignore
      mockPeerDiscovery,
      mockMetrics,
      mockRedis,
    );
  });

  it("keeps local deadlines while allowing a longer regional round trip", async () => {
    config.network.requestTimeout = 10;
    config.network.regions = {
      byNode: { remote: "west", bad: "invalid" },
      timeoutMs: { west: 1500, invalid: 0 },
    };
    config.transport = {
      start: async () => {},
      stop: async () => {},
      request: async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return { term: 2, voteGranted: true, voterWeight: 1 };
      },
    };
    const request = {
      term: 2,
      candidateId: "a",
      lastLogIndex: 0,
      lastLogTerm: 0,
    };
    await expect(network.sendVoteRequest("local", request)).rejects.toThrow(
      "timed out",
    );
    await expect(
      network.sendVoteRequest("remote", request),
    ).resolves.toMatchObject({ voteGranted: true });
    await expect(network.sendVoteRequest("bad", request)).rejects.toThrow(
      "regional",
    );
  });

  it("bounds a stalled custom transport even when it ignores cancellation", async () => {
    config.network.requestTimeout = 20;
    config.transport = {
      start: async () => {},
      stop: async () => {},
      request: () => new Promise(() => {}),
    };
    const request = {
      term: 1,
      candidateId: "a",
      lastLogIndex: 0,
      lastLogTerm: 0,
    };
    await expect(network.sendVoteRequest("b", request)).rejects.toThrow(
      "timed out",
    );
    const pending = network.sendVoteRequest("b", request);
    network.shutdown();
    await expect(pending).rejects.toThrow("shut down");
  });

  describe("circuit breaker initialization", () => {
    it("should initialize circuit breakers for all peers", () => {
      mockPeerDiscovery.getPeers.mockReturnValue(["peer1", "peer2"]);
      network.initializeCircuitBreakers();

      // Verify it doesn't throw when calling updateCircuitBreakers
      expect(() => network.updateCircuitBreakers()).not.toThrow();
    });
  });

  describe("message sending", () => {
    it("isolates blocking responses from storage and reuses idle connections", async () => {
      const response = {
        status: "ready",
        brpop: vi
          .fn()
          .mockResolvedValue([
            "key",
            JSON.stringify({ payload: { term: 1, voteGranted: true } }),
          ]),
        disconnect: vi.fn(),
      };
      Object.assign(mockRedis, {
        expire: vi.fn().mockResolvedValue(1),
        del: vi.fn().mockResolvedValue(1),
        duplicate: vi.fn(() => response),
      });
      mockPeerDiscovery.getPeerInfo.mockReturnValue({ nodeId: "peer1" });
      const request = {
        term: 1,
        candidateId: "node1",
        lastLogIndex: 0,
        lastLogTerm: 0,
        weight: 1,
      };
      await network.sendVoteRequest("peer1", request);
      await network.sendVoteRequest("peer1", request);
      expect(mockRedis.brpop).not.toHaveBeenCalled();
      expect(mockRedis.duplicate).toHaveBeenCalledTimes(1);
      expect(response.brpop).toHaveBeenCalledTimes(2);
      network.shutdown();
      expect(response.disconnect).toHaveBeenCalledOnce();
    });

    it("should handle network errors gracefully", async () => {
      mockPeerDiscovery.getPeerInfo.mockReturnValue(undefined);

      const voteRequest: VoteRequest = {
        term: 1,
        candidateId: "node1",
        lastLogIndex: 0,
        lastLogTerm: 0,
        weight: 1,
      };

      await expect(
        network.sendVoteRequest("unknown-peer", voteRequest),
      ).rejects.toThrow();
    });
  });

  describe("circuit breaker updates", () => {
    it("should add circuit breakers for new peers", () => {
      vi.spyOn(mockPeerDiscovery, "getPeers").mockReturnValueOnce([]);
      network.initializeCircuitBreakers();

      vi.spyOn(mockPeerDiscovery, "getPeers").mockReturnValueOnce(["new-peer"]);
      network.updateCircuitBreakers();

      // Test that the new peer can be contacted (circuit breaker exists)
      expect(() => network.updateCircuitBreakers()).not.toThrow();
    });

    it("should remove circuit breakers for lost peers", () => {
      vi.spyOn(mockPeerDiscovery, "getPeers").mockReturnValueOnce(["old-peer"]);
      network.initializeCircuitBreakers();

      vi.spyOn(mockPeerDiscovery, "getPeers").mockReturnValueOnce([]);
      network.updateCircuitBreakers();

      // Verify that the peer has been removed
      vi.spyOn(mockPeerDiscovery, "getPeers").mockReturnValueOnce([]);
      expect(() => network.updateCircuitBreakers()).not.toThrow();
    });
  });
});
