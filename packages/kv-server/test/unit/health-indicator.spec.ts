import { RaftHealthIndicator } from "../../src/health/indicators/raft.health";
import type { RaftService } from "../../src/raft/raft.service";
import { it, expect, describe } from "vitest";
import { BaseHealthIndicator } from "../../src/shared/base/base-health-indicator";

class TestHealthIndicator extends BaseHealthIndicator {
  check(result: () => Promise<boolean>) {
    return this.checkHealth("test", result);
  }
}

describe("health indicator", () => {
  const indicator = new TestHealthIndicator();

  it.each([true, false])("reports health for %s", async (healthy) => {
    expect(await indicator.check(async () => healthy)).toEqual({
      test: {
        status: healthy ? "up" : "down",
        message: healthy ? "test is healthy" : "test is not healthy",
      },
    });
  });

  it("reports a failed check as down", async () => {
    const result = await indicator.check(async () => {
      throw new Error("unavailable");
    });
    expect(result).toEqual({
      test: {
        status: "down",
        message: "test health check failed: unavailable",
      },
    });
  });
});

it.each([
  ["leader", true, "up"],
  ["follower", true, "up"],
  ["candidate", false, "down"],
  ["follower", false, "down"],
] as const)(
  "checks readiness for %s with known leader %s",
  async (state, known, status) => {
    const service = {
      getNodeId: () => "a",
      isLeader: () => state === "leader",
      getState: () => state,
      getMetrics: () => undefined,
      hasLeader: () => known,
    };
    const result = await new RaftHealthIndicator(
      service as unknown as RaftService,
    ).isHealthy("raft");
    expect(result.raft.status).toBe(status);
  },
);
