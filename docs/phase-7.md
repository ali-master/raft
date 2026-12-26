# Phase 7 · Developer tools

All 15 developer tools live alongside the core libraries under `packages/`. Bun discovers these workspaces through `packages/*`. Run `bun install --frozen-lockfile` at the root and build the workspace before testing. In each package run `bun run build` then `bun run test`. The checks import the public entry point and exercise emitted JavaScript. Use Node 22.22+ or Bun 1.5 as indicated. No registry publication is required.

## @usex/raft-cli

Start the [local Observatory](phase-5.md) on a disposable cluster. Set `RAFT_URL` to its loopback origin if different from `http://127.0.0.1:3210`. Run `node packages/cli/dist/cli.js status` for JSON or use the installed `raft` executable. Redirects and remote URLs are rejected. Only use this with a trusted local server.

Commands that affect the session require a final `--confirm`. Use `raft transfer node-2 --confirm` or `raft snapshot --confirm`. The commands `start` and `stop` take a node ID. The commands `fail-leader` and `heal` act on the cluster. Server-side readiness, busy and observation-only checks still apply. On a timeout read status before retrying. The CLI test uses a loopback HTTP server. A live five-node smoke test also read status and created a snapshot.

## @usex/raft-testing

```ts
import { simulate } from "@usex/raft-testing";
const frames = simulate({ seed: 42, steps: 120, loss: 3, maxDelay: 2, reverseTies: false });
if (frames.at(-1)?.issues.length) throw new Error("Safety check failed");
```

This is the [three-voter model](phase-5.md) used by Observatory. Record the entire input to reproduce the schedule. Steps range from 1 to 500, loss is a percentage, delay ranges from 1 to 30 ticks and seeds are unsigned 32-bit integers. Frames contain virtual time, isolation, local logs, roles, events and accumulated safety issues. The package check exercises deterministic replay. The playground suite also sweeps 2,000 scenarios. Use real nodes separately to test storage and networking.

## @usex/raft-storage-sqlite

Use `import { sqlite } from "@usex/raft-storage-sqlite"` and pass `const storage = sqlite("./node-1.db")` as the node's storage option. Use a distinct path per node. Stop the node before calling `storage.close()`. The factory uses node:sqlite, supported by the tested Node and Bun runtimes. For an existing Bun database pass it to the exported `SQLiteStorage` constructor and close the database yourself. Pair this backend with explicit voters and a transport for a Redis-free cluster. The check writes to disk, closes, reopens, enumerates keys and deletes an entry.

## @usex/raft-transport-tcp

Import `TcpTransport` and construct `new TcpTransport("a", { a: { host: "127.0.0.1", port: 7001 }, b: { host: "127.0.0.1", port: 7002 } })`. Set it as `transport` in the matching node configuration. Use the same codec and size limit at each endpoint. The package exports the core codecs and TcpTls type. Use the [mutual TLS and identity options](phase-6.md) outside local tests. The package check exchanges a real vote on ephemeral loopback ports.

## @usex/raft-transport-grpc

Import `GrpcTransport` instead of TcpTransport for a gRPC cluster. Use the same ID and endpoint map format with dedicated ports. All members must agree on the transport. The package exports `grpcSchema` for the Protobuf frame, along with the same inner codecs. Supply matching gRPC channel and server credentials through the fifth constructor argument on external networks. The check starts two gRPC endpoints, exchanges a vote and closes both servers and clients.

## @usex/raft-scheduler

Use one `CoordinationStateMachine` per node. Pass the same instance to both the node and scheduler. The class moved to core and remains exported by Nest. Read the [coordination migration requirements](phase-3.md) before introducing its command envelope or snapshot format.

```ts
import { schedule } from "@usex/raft-scheduler";
const stop = schedule(node, machine, {
  name: "reconcile", expression: "0 */5 * * * *", timeZone: "UTC",
  work: async slot => reconcile(slot), onError: console.error,
});
// During shutdown
await stop();
```

Register on all nodes with matching names, time zones, synchronized clocks and expressions. Only the leader claims a slot. The replicated maximum slot suppresses duplicates after failover. A read barrier and term check precede work. Crashes can leave a claimed job unfinished. Make external writes idempotent and monitor failures. Long-running jobs skip overlapping ticks. The tests cover a real timer, duplicate claims across snapshot restoration and term changes.

## @usex/raft-lock

Install the same coordination state machine as for scheduling. On the leader use `await withLock(node, machine, "ledger", 30000, async (token, expiresAt) => writeIfNewer(token, expiresAt))`. The replicated permit uses the same `lock:` prefix as Nest. A contender fails immediately after the conflicting claim is applied. The callback receives a monotonic fencing token and an absolute Unix millisecond expiry.

Persist and enforce the token at the protected resource. Work can outlive a TTL and a successful external effect may precede an expiry or release error. There is no implicit renewal, cancellation or retry. Keep clocks synchronized. The package check exercises contention, exception propagation, release and fencing.

## @usex/raft-otel

After initializing OpenTelemetry, call `const instruments = telemetry(clusterId, tracerProvider, meterProvider)`. The providers default to the global registrations. Supply `tracer: instruments.tracer` in the Raft configuration and call `const detach = instruments.observe(node)`. Invoke `detach()` before disposing the node. The host owns exporter configuration, flushing and SDK shutdown.

The gauges raft.term, raft.commit.index and raft.apply.lag carry cluster and node IDs. Apply lag counts committed entries waiting to apply. The test collects a real SDK batch and confirms detaching stops sampling. An SDK can retain the final point. See [RPC trace propagation](phase-5.md) for the corresponding spans.

## @usex/raft-mcp

Configure an MCP host with command `node`, argument `/absolute/path/to/raft/packages/mcp/dist/cli.js` and environment `RAFT_URL=http://127.0.0.1:3210`. The installed executable is `raft-mcp`. Use a trusted local Observatory and a trusted host. The server uses the official MCP SDK over stdio.

- `raft_cluster_status` lists replicas, terms, roles and commit positions.
- `raft_explain_election` reports visible leadership and candidates in the current sample. A sample cannot establish the history of a vote.
- `raft_compare_logs` compares sampled entry terms, types and variant numbers. Uncommitted differences can be transient.
- `raft_diagnose_replication` compares each commit index with the highest observed commit and reports unapplied and uncommitted counts.
- `raft_analyze_performance` reports traffic, observed latency and the failed message fraction.

Controls are absent by default. Set `RAFT_MCP_ALLOW=raft_create_snapshot,raft_transfer_leadership,raft_simulate_failure` or a subset to register them. Transfer accepts `nodeId`. Simulation stops the current playground leader. Use the dashboard or CLI heal command for recovery. Each invocation requires affirmative MCP form elicitation by the host. Missing support, denial and session changes prevent execution. Never auto-approve these forms. A session check cannot freeze leadership while the request is in flight.

The SDK client test checks tool discovery, reports and denied and approved mutations. The five read tools were also exercised over stdio against a disposable live cluster.

## @usex/raft-react

Import `useRaftStatus` and call `const { connected, frame } = useRaftStatus("/api/events")` at the top level of a React component. Serve it from the Observatory origin or configure a trusted same-origin SSE proxy. Render an unavailable state until connected. The hook clears stale data on malformed messages and disconnect, uses native EventSource reconnection and closes the stream on a URL change or unmount. It issues no requests during server rendering. The check mounts React in a DOM, sends events and verifies cleanup.

## @usex/raft-hono

Import `raft` from the package and chain `new Hono().use("/internal/*", raft(node)).get("/internal/id", c => c.text(c.get("raft").getNodeId()))`. Use the same typed node in handlers for reads or validated commands. Scope the middleware to trusted routes. The Hono 5 request check verifies that an unrelated route cannot see the binding.

For all framework adapters the host starts a single node before serving requests, owns authentication and input validation, and stops the node after draining HTTP. They add no administrative routes or automatic retries. Avoid registering another binding named raft.

## @usex/raft-elysia

Use `new Elysia().use(raft(node)).get("/internal/id", ({ raft }) => raft.getNodeId())` with the package's named raft export. Install the plugin before defining handlers that need the binding. The package check exercises the request handler and verifies that the node retains object identity.

## @usex/raft-fastify

Import `raft` and run `await app.register(raft(node))` on Fastify 5 before registering dependent routes. Access the node with `app.getDecorator<typeof node>("raft")`. For isolation, register inside a child scope. The package check injects a request inside that scope and verifies that the parent has no raft decorator.

## @usex/raft-bench

Run against disposable data. Warm up independently, then call `await benchmark({ label: "baseline", workload: "three-voter-64B", iterations: 1000, concurrency: 4 }, i => leader.appendLog(command(i)))`. Pass a bounded operation that rejects on failure. Include topology, payload size and durability mode in the workload. Count and concurrency are added to the workload ID.

Save the JSON and open two comparable reports in Observatory. The runner records wall duration, successful operations per second, counts and nearest-rank p50, p95 and p99 milliseconds for successes. All-failure runs report zero latency and throughput. Check failures first. This closed-loop runner caps iterations at one million and concurrency at 1,024. The test injects deterministic failures. A local smoke run also applied all 20 writes to a real single-voter node.

## @usex/create-raft-app

Use `npx @usex/create-raft-app@0.1.0 my-counter` or run `node packages/create-raft-app/dist/cli.js my-counter` from the built workspace. The executable is named `create-raft-app`. The target must be new and its parent must exist. The generator copies the installed core distribution and license to vendor/raft and runs Bun install with dependency scripts disabled. A failed install leaves the new directory for inspection. Run `bun install --ignore-scripts` there to retry.

Enter the project and run `bun start` twice with Node 22.22+ on PATH. The counter advances from 1 to 2 through a local SQLite database, Raft log and loopback TCP endpoint. Run only one process per directory. The starter is deliberately single-voter. The generator test creates a temporary app outside the workspace, rejects overwrite and verifies persistence across separate processes.

## Phase verification

Run these commands from the workspace root with Bun and Node on PATH.

```sh
bun install --frozen-lockfile
bun run build
bun run test:types
bun run lint
node --test packages/*/check.mjs
node --test packages/pack.mjs
```

The archive check packs core and the 15 developer packages, creates a disposable external client and verifies ESM imports and TypeScript resolution with strict indexed access and exact optional properties. Before publication Bun needs overrides for the local @usex/raft and @usex/raft-cli archives in the consumer manifest. The test creates those overrides automatically. Registry access or a populated package cache is needed for third-party dependencies.

The final local checks passed 564 tests including 300 core checks plus the opt-in MinIO case, 82 Nest, 31 Nest playground, 70 KV, one SDK, 43 dashboard, 15 live command, two Grafana, two operator and 17 developer package checks. The Helm rendering checks, Prometheus alert fixtures, bounded TLC model, negative control, clean build, local Chromium check, CLI and stdio checks were separate. These checks cover local installations and disposable infrastructure.
