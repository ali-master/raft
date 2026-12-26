import { ConfigService } from "@nestjs/config";
import { vi, it, expect, describe, afterEach } from "vitest";
import { RaftConfigFactory } from "../../src/shared/config/raft.config";
import { RedisConfigFactory } from "../../src/shared/config/redis.config";

describe("Raft Redis namespace", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("uses explicit StatefulSet identities for bootstrap and admission", () => {
    vi.stubEnv("RAFT_NODE_ID", "db-0");
    const load = () =>
      RaftConfigFactory.createRaftConfiguration(new ConfigService());
    vi.stubEnv("RAFT_VOTERS", "db-0, db-1,db-2");
    expect(load()).toMatchObject({
      peers: ["db-0", "db-1", "db-2"],
      admittedNodes: ["db-0", "db-1", "db-2"],
    });
    for (const bad of ["db-1", "db-0,db-0", "db-0,", ""]) {
      vi.stubEnv("RAFT_VOTERS", bad);
      expect(load).toThrow("RAFT_VOTERS");
    }
  });
  it.each([
    [undefined, "raft:cluster-a:"],
    ["custom:", "custom:"],
    ["", ""],
  ])("preserves the configured prefix %s", (prefix, expected) => {
    vi.stubEnv("RAFT_REDIS_KEY_PREFIX", prefix);
    const config = new ConfigService();
    expect(
      RedisConfigFactory.createRaftConfig(config, "cluster-a").keyPrefix,
    ).toBe(expected);
  });
});
