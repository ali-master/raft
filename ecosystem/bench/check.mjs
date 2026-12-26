import assert from "node:assert/strict";
import { it } from "node:test";
import { benchmark } from "@usex/raft-bench";
it("limits concurrency and excludes failures from throughput", async () => {
  const options = {
    label: "baseline",
    workload: "write-64",
    iterations: 12,
    concurrency: 3,
  };
  let active = 0;
    let peak = 0;
  const { metrics } = await benchmark(options, async (i) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    if (i % 2) throw new Error("offline");
  });
  assert.equal(peak, 3);
  assert.equal(metrics.opsPerSecond, 6000 / metrics.elapsedMs);
  assert.equal(metrics.failures, 6);
  assert.ok(metrics.p99Ms >= metrics.p50Ms);
  const failed = await benchmark(options, async () => {
    throw new Error("fail");
  });
  assert.equal(failed.metrics.opsPerSecond, 0);
  await assert.rejects(
    benchmark({ ...options, iterations: 0 }, async () => {}),
  );
});
