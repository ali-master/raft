import assert from "node:assert/strict";
import { it } from "node:test";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { telemetry } from "@usex/raft-otel";
class Reader extends MetricReader {
  async onForceFlush() {}
  async onShutdown() {}
}
it("collects scoped gauges and removes callbacks", async () => {
  const reader = new Reader();
  const provider = new MeterProvider({ readers: [reader] });
  const t = telemetry("alpha", undefined, provider);
  let observations = 0;
  const stop = t.observe({
    getNodeId: () => "a",
    getCurrentTerm: () => ++observations,
    getCommitIndex: () => 19,
    getLastApplied: () => 17,
  });
  const read = async () =>
    (await reader.collect()).resourceMetrics.scopeMetrics
      .flatMap((s) => s.metrics)
      .find((m) => m.descriptor.name === "raft.apply.lag")?.dataPoints[0];
  try {
    const point = await read();
    assert.equal(point.value, 2);
    assert.equal(point.attributes["raft.cluster"], "alpha");
    stop();
    await read();
    assert.equal(observations, 1);
  } finally {
    await provider.shutdown();
  }
});
