# Phase 5 · Observatory

Start a disposable Redis instance using the playground configuration, then run `bun run --cwd packages/raft/playground dashboard`. Open the loopback URL printed at startup. Use disposable clusters for fault injection. Run `bun run --cwd packages/raft/playground test` for the dashboard models, assets and HTTP boundaries, and `node_modules/.bin/tsc --noEmit -p packages/raft/playground` for the UI types.

Choose **Explore cluster** for replay, inspectors, the incident timeline, cluster reports, benchmarks and simulation. The safety result stays visible with the section collapsed. **Chaos Studio** and the history slider are directly above it. Selecting a different time frame resets open analysis panels to avoid mixing their results.

## Time travel

Drag **Time travel** left to inspect an earlier cluster state. Return to live with the button or rightmost position. The browser samples up to 120 frames roughly once a second and on status changes. Selecting a frame pins the window while live capture continues. The view hides mutation controls, drops animated packets and excludes events beyond the frame's sequence. It does not roll back the cluster or cancel operations already submitted. Session changes and page reloads discard history. The event feed is separately bounded, so older frames can have gaps. The time travel test covers sampling, eviction, session changes, event bounds and read-only state.

## Election replay

Open **Election replay**, choose **First**, then step through vote requests, responses and role transitions. **Follow latest** resumes tracking. Selection uses the event ID, so new arrivals leave the selected step in place until it expires. For a stable feed use time travel first. Sequence is the dashboard's observation order. Missing events or votes outside the retained feed cannot be inferred. The election replay test checks ordering across terms, heartbeat exclusion and preservation of the live feed.

## Log comparison

Expand **Log comparison** to align the last 16 entries per node by index. **Differs** marks differing terms, command types or payload checksum groups. Variant numbers are temporary, local to one row of one frame. A difference in uncommitted entries can be normal during an election. **Behind** means the node's tail is below the index. **Compacted** means its log starts later. **Outside window** means no entry was sampled at that index. The log diff test covers all three cases and differing variants. This view does not prove payload integrity.

## Chaos Studio

In a live, controllable dashboard, expand **Chaos Studio**. Actions immediately affect the disposable playground. Wait for the cluster to stabilize before each experiment. **Restore cluster** starts stopped nodes and heals partitions. The action API serializes operations and rejects observation-only sessions.

### Isolate leader

Choose **Isolate leader** with at least three running nodes and an elected leader. This blocks both directions between a strict minority containing the leader and all other running nodes. Watch the majority elect a successor and then restore. The split uses node count, so use equal-weight voters. The partition test checks even and odd sizes, missing leaders and too few nodes. The existing split-network control still supports a two-way tie.

### Stop two nodes

Choose **Stop two nodes** to stop the first two running followers together. This keeps voting membership intact. A three-voter cluster will lose availability. Restore even if one stop fails. The paired stop test covers partial failure, waiting for both operations and rejecting insufficient followers.

### Delay RPCs

Choose **Delay RPCs** to add a random 50–250 ms before each send for ten seconds. Received RPC duration includes the delay. The active timed fault appears in the studio heading. Another timed fault replaces it. Restore clears it early, while already delayed sends finish normally. The deterministic jitter test injects a clock and random source to verify bounds and expiry.

### Drop RPCs

For ten seconds, each unblocked outbound request has an independent 30% chance of immediate failure before transport. Inspect failed requests in Activity. The fault operates on whole requests and does not model TCP retransmission timing. The packet loss test checks the probability boundary and replacement by another fault.

### Persistence failure semantics

A failing storage adapter used to expose pending entries to replication before persistence. Local and follower appends now share one queue per log. Entries become visible when the authoritative store succeeds. With WAL enabled a subsequent mirror failure still leaves the index reserved because recovery reads the WAL. A failed request can therefore have an uncertain outcome. Use request deduplication for retries.

Run `bun run --cwd packages/raft test run test/core/raft-log.spec.ts test/integration/spec-compliance.spec.ts`. The delayed write test reproduced two visible entries before the first write finished. After the fix the visible count stays zero. Additional cases exercise follower retries and a failed WAL versus a failed mirror.

### Fill disk

Select **Fill disk** and append an entry. For ten seconds the playground rejects application entries before WAL writes with ENOSPC. Consensus metadata and no-op entries remain available. No disk space is consumed by the fault. The unit test checks filtering. Run `bun run --cwd packages/raft build` then `bun run --cwd packages/raft/playground test:commands` with Docker to verify that the leader's last index stays unchanged and writes recover after clearing the fault on three nodes.

### Slow disk

Select **Slow disk** then append an entry or a burst. Each application entry waits 150 ms at each participating node's WAL boundary for ten seconds. Already delayed writes complete after the fault ends. The slow disk test verifies that a delayed write reaches its destination exactly once.

### Corrupt snapshot copy

Create a snapshot from the Experiment menu after committing a write, then choose **Corrupt snapshot copy**. This reads the leader's latest snapshot with `await node.readSnapshot()`, checks the original using `verifySnapshot(bytes, index, term)`, flips one bit in memory and checks again. A successful drill produces a corruption detection event. The API returns null before the first snapshot. Treat the returned bytes as sensitive. The verifier rejects unchecksummed legacy files. No bytes are returned via HTTP. Run the Docker command suite with `-t "corruption drill"` to check detection and preservation of the original.

### Interrupt Redis

Choose **Interrupt Redis** to reject new commands on the playground nodes' main Redis clients for ten seconds. These handle outbound messaging, persistence and discovery. Dedicated blocking listeners, commands already in flight and other processes remain untouched. Quit is allowed for cleanup. A failed mirrored write can subsequently commit, so reconcile before retrying. Unit tests check expiry and shutdown. The Docker suite's Redis outage test verifies a failed proposal and successful recovery.

### Restart during replication

Choose **Restart during replication** on a healthy cluster. This submits an increment and triggers a single follower recreation when the leader sends a nonempty AppendEntries to it. The operation waits for the write, restart and cluster stabilization. A failed operation may have incremented the counter. The Docker suite's restart test checks that the original follower was replaced and its applied index catches up.

### Rolling restart

Run on a healthy unweighted cluster of at least three voters without partitions, timed faults or joint membership. The studio recreates each voter once using the current binary, transfers leadership before replacing a leader, waits for stability and allows up to ten seconds for each replacement to apply the sampled commit index. Inspect the rolling restart events for progress. A failure stops the sequence. Restore and inspect before attempting another run. This simulates deployment order without installing a new version. The Docker suite checks all three node identities and a subsequent write.

### Automatic safety checks

Each displayed frame checks for multiple leaders in a term, conflicts between committed log entries and violations of applied ≤ commit ≤ last log index. Election checks also include retained leader events. Different terms may temporarily have different leaders. Uncommitted suffixes can diverge. Alerts are scoped to the sampled view, with gaps possible during reconnection and beyond retention limits. The safety checks test covers each violation and the uncommitted exception. These checks are diagnostic and cannot prove correctness.

## Network topology

Select a node in the topology and expand **Link status**. Outbound and inbound columns describe which node initiated the RPC. Each value is the latest round-trip duration within five seconds of the frame. Offline and blocked states override samples. Failed requests and missing samples have separate labels. The topology timing test checks direction, pending sends, failure and expiry.

## Voting quorum

Expand **Voting quorum** to see voter weight and bidirectional reachability from the highest-term running leader. Joint membership requires strictly more than half of both voter sets. Missing voters count toward total weight. Weights come from the reference node's explicit configuration with the same fallback of one as the core. Reachability uses running state and simulated partitions. It cannot certify recent acknowledgements or account for all packet loss. Current-term vote replies are separately deduplicated by candidate and voter. Tests cover fractional weights, absent voters, joint majorities and duplicate responses.

## Replication heatmap

Expand **Replication heatmap** to compare the last 20 samples in the selected frame. Each cell reports the highest running commit index minus that node's applied index, floored at zero. The bands are caught up, 1–9 and 10+ entries behind. A dash indicates missing data. The heatmap test checks measured lag and all display boundaries.

## Snapshot explorer

Compare creation events by node, term, included index, application byte count and change from the previous retained snapshot on that node. In live control sessions choose **Verify latest files** to read `GET /api/snapshots`. The response contains current encoded lengths including headers and verification results. No snapshot contents or paths are returned. A missing, legacy, concurrently replaced or damaged file may be unverified. Checks are point-in-time and read files into memory. The snapshot explorer tests verify per-node deltas and the HTTP metadata allowlist with real snapshots.

## WAL inspector

In a live controlled session, open **WAL inspector** and choose **Read segments**. Expand individual reports for the last 16 persisted record headers. The index represents the entry index, snapshot boundary or metadata commit index. `GET /api/wal` uses `await node.getLog().inspectWAL()`. A disabled WAL yields no report. Payloads, votes, paths and checksums are excluded.

The scan rereads every known segment, checks its metadata against the engine, decodes compressed records and verifies sizes and enabled checksums. Pending buffered writes are excluded. Concurrent rotation or writes can yield a changed or unreadable result. Retry when idle before diagnosing corruption. This is a read-only check, with no automatic repair. Run `bun run --cwd packages/raft test run test/persistence/wal-engine.spec.ts` for disk corruption, payload isolation and tail limits. The Docker suite checks the three-node endpoint.

## Distributed tracing

Pass a tracer from your application's OpenTelemetry provider to each node.

```ts
import { trace } from "@opentelemetry/api";
import { RaftNode } from "@usex/raft";

const node = new RaftNode({
  ...config,
  tracer: trace.getTracer("orders.raft"),
}, stateMachine);
```

Initialize the application's provider, context manager, sampling policy and exporter before starting the nodes. Shut down the provider after the nodes. Omitting `tracer` disables the instrumentation. Redis and custom transports share the optional W3C `traceparent` envelope field. Preserve this field in custom codecs. Only accept trace context from trusted cluster peers. The library sends no baggage or command bodies. Client and server spans use the RPC method and cluster, node and peer identifiers. RPC errors mark the span without exporting exception contents. Treat identifiers as operational metadata.

Run `bun run --cwd packages/raft test run test/integration/transport.spec.ts test/network` to check a remote AppendEntries parent, matching trace ID and attribute allowlist with a real in-memory SDK exporter. No external collector is needed.

## Prometheus role series

Enable `metrics.enablePrometheus` and serve `await node.getPrometheusMetrics()` from a private scrape endpoint per node. The state gauge exports one current role per node and cluster. Values are 0 for follower, 1 for candidate and 2 for leader. A role change removes the previous label set on the next metrics update. Run `bun run --cwd packages/raft test run test/monitoring` to verify that demoting a node leaves another cluster with the same node ID untouched.

## Grafana dashboard

Import [grafana.json](../ops/monitoring/grafana.json) into Grafana. Select a Prometheus source and cluster. Use unique cluster IDs per source, one scrape target per node and a scrape interval of 15 seconds or less. The dashboard shows roles, terms, commit indexes, log lengths, election rate, Redis RPC latency, CPU and memory. The histogram panel requires Redis RPC observations. Empty series indicate missing samples. Graphs of older roles naturally retain the historical samples.

Run `RAFT_TEST_GRAFANA=1 bun test ops/monitoring/grafana.test.ts` with Docker. The test compares query names with the library registry and imports and reads back eight panels from Grafana 12.3.0. All eight queries also passed a Prometheus 3.8 syntax check with a sample cluster. No live production datasource was used.

## Alert rules

Add [alerts.yml](../ops/monitoring/alerts.yml) under Prometheus `rule_files`. Use the scrape job name `raft` or change the up selector. Configure Alertmanager routing separately. Tune thresholds to traffic and recovery time.

- **RaftLeaderCount** reports zero or multiple observed leaders for a minute. Check reachability, terms and scrape freshness before intervening.
- **RaftTargetDown** reports a failing configured target after one minute. Check service discovery and networking. Removed targets and entirely absent clusters need separate inventory monitoring.
- **RaftElectionChurn** flags three observed term changes within five minutes sustained for one minute. Inspect latency, disk and election replay.
- **RaftCommitGap** reports a spread above 100 entries for five minutes. Check follower progress and snapshot transfer.

Use unique cluster IDs, scrape each node once and eliminate duplicate remote-write series. Run `cd ops/monitoring && promtool test rules alerts.test.yml` to check negative, pending, firing and cluster separation cases with synthetic time series.

## Incident timeline

Expand **Incident timeline** to correlate operator actions, failed RPCs, node changes, elections, errors and recovery. The latest 100 retained groups appear in journal order, with time relative to the first displayed group. Adjacent failures on the same route, method and phase within a second are grouped. Use time travel to pin a frame. Clock shifts can affect elapsed time, and omitted events limit conclusions about causality. The timeline test checks grouping on either side of a leader election.

## Multi-cluster dashboard

Start two live dashboards on separate ports, with isolated Redis instances or namespaces. For example, set `RAFT_DASHBOARD_PORT=3211` on the second process. Start the primary with `RAFT_DASHBOARD_PORT=3210 RAFT_DASHBOARD_PEERS=3211,3212` for two peers. Open **Clusters** and choose **Refresh clusters**. Compare leader IDs, running counts and maximum commit indexes. Open a cluster link to control it directly.

Only list trusted local dashboard ports. The primary queries the local summary endpoint of each configured peer with a 1.5 second timeout. It accepts up to twelve ports, rejects redirects and provides no proxy for remote commands or arbitrary URLs. A missing peer appears as unavailable. The cluster panel test starts two real dashboard servers and one invalid responder and checks validation and isolation.

## Benchmark comparison

Run the following on an isolated Redis playground for each version or configuration. Use a new absolute output path and label per run.

```sh
RAFT_BENCH_OUTPUT=/tmp/baseline.json RAFT_BENCH_LABEL=baseline bun run --cwd packages/raft/playground performance
```

The showcase writes a new file after measuring sequential throughput and latency, before concurrent and resource tests. Existing files are protected. The report uses `{ "workload": "counter-3-v1", "label": "baseline", "metrics": { "ops/s at 100": 45 } }` with one rate and failure count per batch, successful latency percentiles in milliseconds and failed sample count. Rates exclude failed writes. Keep hardware, storage, topology and workload fixed across runs.

Open **Benchmark comparison**, select baseline and candidate JSON files and compare locally. Reports must have matching workload names and metric keys, at most 100 nonnegative finite measurements and at most 64 KiB each. Change is relative to the baseline. A zero baseline yields a dash. Higher throughput and lower latencies or failure counts are favorable. Unit tests cover rejected reports, zero baselines, percentage calculation and failed operations. No performance claim follows from these tests.

## Deterministic simulator

Open **Seeded Raft simulator**, set an unsigned 32-bit seed, 1–500 virtual ticks, maximum delay of 1–30 ticks and 0–100% packet loss. **Reverse ties** flips delivery order within the same tick. Run and scrub the tick slider to see proposed values, terms, roles, commits, messages and cumulative safety warnings. Replay a failing sweep by entering its printed options unchanged. All simulation runs stay in the browser.

The fixed three-voter model uses randomized election deadlines, majority votes with log freshness, full-prefix AppendEntries, current-term commits and delayed or dropped messages. Every 29 ticks a partition toggles. Every 41 ticks a node stops or restarts with its durable vote, term and log. It checks election safety, leader completeness and conflicting committed entries. It omits production transports, storage failures, membership changes and snapshotting. It tests a model, independently of the library integration suite.

Run `bun run --cwd packages/raft/playground test`. The sweep covers 2,000 scenarios of 100 ticks, with maximum delay 1 + seed modulo 6, loss percentage seed modulo 31 and reversed ties for even seeds. Additional tests require deterministic replay, healthy commits, scheduling sensitivity, input bounds and zero commits under complete packet loss.

## Bounded formal verification

[Raft.tla](../formal/Raft.tla) models nondeterministic campaigns, votes, elections, replication and commits. [Raft.cfg](../formal/Raft.cfg) bounds the search to three voters, two terms, one log slot and a quorum of two. TLC checks type safety, election safety, committed-value agreement and the presence of committed entries on later active leaders. The model abstracts acknowledgements as current votes or matching copies. It excludes message queues, liveness, dynamic membership, multiple slots, persistence and implementation-level behavior.

Use Java and a trusted [TLA+ tools release](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4). Run `TLA_JAR=/absolute/path/to/tla2tools.jar ./formal/check.sh`. With v1.7.4 TLC explored 2,247 distinct states without violating the invariants. The script also requires TLC to reject a negative control with quorum one. These results apply to the bounded model only.

## Phase verification

Run the [workspace checks](phase-2.md#phase-verification), SDK tests, Docker command tests, Grafana tests, alert fixtures and formal checks above. The checkpoint passed builds, lint, type checks and 521 tests across core (287), Nest (82), Nest playground (31), KV (60), SDK (1), dashboard (43), live commands (15) and Grafana (2). The rule and model checks are additional.

An isolated five-node Chromium smoke test checked historical control removal, live writes, opening analysis panels, WAL verification, the clusters list and simulator output. At 390 px the page had no horizontal overflow. A production telemetry backend, physical disk or network failure, real version upgrade and full benchmark workload were outside this validation.
