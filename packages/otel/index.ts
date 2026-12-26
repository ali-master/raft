import { trace, metrics } from "@opentelemetry/api";
import type { RaftNode } from "@usex/raft";

export function telemetry(
  clusterId: string,
  tracing = trace.getTracerProvider(),
  meters = metrics.getMeterProvider(),
) {
  const meter = meters.getMeter("@usex/raft");
  const term = meter.createObservableGauge("raft.term");
  const commit = meter.createObservableGauge("raft.commit.index");
  const lag = meter.createObservableGauge("raft.apply.lag");
  const instruments = [term, commit, lag];
  return {
    tracer: tracing.getTracer("@usex/raft"),
    observe(
      node: Pick<
        RaftNode,
        "getNodeId" | "getCurrentTerm" | "getCommitIndex" | "getLastApplied"
      >,
    ) {
      const attributes = {
        "raft.cluster": clusterId,
        "raft.node": node.getNodeId(),
      };
      const callback: Parameters<typeof meter.addBatchObservableCallback>[0] = (
        batch,
      ) => {
        const index = node.getCommitIndex();
        batch.observe(term, node.getCurrentTerm(), attributes);
        batch.observe(commit, index, attributes);
        batch.observe(lag, index - node.getLastApplied(), attributes);
      };
      meter.addBatchObservableCallback(callback, instruments);
      return () => meter.removeBatchObservableCallback(callback, instruments);
    },
  };
}
