import { performance } from "node:perf_hooks";

export async function benchmark(
  options: {
    label: string;
    workload: string;
    iterations: number;
    concurrency?: number;
  },
  operation: (iteration: number) => Promise<unknown>,
) {
  const { label, workload, iterations, concurrency = 1 } = options;
  if (
    !label.trim() ||
    !workload.trim() ||
    !Number.isSafeInteger(iterations) ||
    iterations < 1 ||
    iterations > 1_000_000 ||
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > Math.min(iterations, 1024)
  )
    throw new RangeError("Invalid benchmark options");
  const latencies: number[] = [];
  let next = 0;
  const start = performance.now();
  async function worker() {
    while (next < iterations) {
      const i = next++;
      const before = performance.now();
      try {
        await operation(i);
        latencies.push(performance.now() - before);
      } catch {
        /* Only successful calls contribute to latency. */
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  const elapsedMs = Math.max(performance.now() - start, Number.EPSILON);
  latencies.sort((a, b) => a - b);
  const percentile = (q: number) =>
    latencies[Math.ceil(latencies.length * q) - 1] ?? 0;
  return {
    label,
    workload: JSON.stringify([workload, iterations, concurrency]),
    metrics: {
      elapsedMs,
      successes: latencies.length,
      failures: iterations - latencies.length,
      opsPerSecond: (1000 * latencies.length) / elapsedMs,
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      p99Ms: percentile(0.99),
    },
  };
}
