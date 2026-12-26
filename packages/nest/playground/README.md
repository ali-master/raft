<div align="center">
  <img src="../../../assets/logo.svg" alt="Raft Quorum mark" width="88" height="88" />
  <h1>Raft · NestJS Playground</h1>
  <p>Explore application patterns around distributed consensus.</p>
  <p><a href="../../../README.md">Workspace</a> · <a href="../README.md">NestJS integration</a> · <a href="../../raft/playground/README.md">Live Observatory</a></p>
</div>

This private workspace runs a NestJS HTTP and Socket.IO application with cache, task queue, lock, game, and monitoring examples. It is an executable teaching application, not a package to install as a production cache or lock manager.

**Current limits.** Reads use local state. A partition can make a read stale. The application state machine applies committed commands and restores snapshots. Treat the examples as demonstrations.

For a complete working custom state-machine integration, use the [NestJS package guide](../README.md#use-your-own-state-machine). For live cluster experiments, measured RPC metrics, and leader-to-node tasks, use [Raft Observatory](../../raft/playground/README.md).

## Contents

- [Start the application](#start-the-application)
- [Configuration](#configuration)
- [HTTP conventions and current validation behavior](#http-conventions-and-current-validation-behavior)
- [Cluster API](#cluster-api)
- [Cache API](#cache-api)
- [Task queue API](#task-queue-api)
- [Lock API](#lock-api)
- [Game API](#game-api)
- [Monitoring API](#monitoring-api)
- [Socket.IO clients](#socketio-clients)
- [Optional adaptive-consensus module](#optional-adaptive-consensus-module)
- [CLI and package commands](#cli-and-package-commands)
- [Troubleshooting and tests](#troubleshooting-and-tests)

## Start the application

Requirements: Bun >= 1.4.3 and Redis. Use a dedicated Redis database for these experiments:

```bash
docker run --rm --name nest-playground-redis -p 127.0.0.1:6389:6379 redis:7-alpine
```

In another terminal, from the repository root:

```bash
bun install --frozen-lockfile
bun run --cwd packages/raft build
bun run --cwd packages/nest build
bun run --cwd packages/nest/playground build
cd packages/nest/playground

export REDIS_HOST=127.0.0.1
export REDIS_PORT=6389
export NODE_ID=node-1
export CLUSTER_ID=nest-playground-example
export HTTP_PORT=3001
export RAFT_DATA_DIR=./data/readme-node-1
bun run start:prod
```

The server uses Bun to run compiled JavaScript. Compilation is needed for Nest constructor-injection metadata; do not replace this with direct execution of the TypeScript application entry point. For rebuilds while developing, use `bun run start:dev`.

Open [Swagger](http://localhost:3001/api). Its JSON document is at `/api-json`. The main application has no global `/api` route prefix; the documentation UI path does not prefix business routes.

In a third terminal:

```bash
export API=http://127.0.0.1:3001
curl -sS "$API/cluster/leader"
curl -sS "$API/cache/stats"
curl -sS "$API/tasks/stats"
curl -sS "$API/monitoring/dashboard"
```

Wait for `hasLeader: true` before attempting mutations. On a clean instance, the cache and task counts begin at zero. Stop with `Ctrl+C`.

### Three processes

From the playground directory, export Redis settings and run:

```bash
REDIS_HOST=127.0.0.1 REDIS_PORT=6389 CLUSTER_ID=nest-three bun run start:cluster
```

This starts `node-1`, `node-2`, and `node-3` on HTTP ports 3001–3003. Ensure no single-node example still occupies those ports. **Unset `RAFT_DATA_DIR` for this command** so each process gets its own default directory; a shared explicit directory would mix their files.

Discovery registers members, but the HTTP `/cluster/nodes` view lists nodes in the current process's engine registry, not all remote processes. Do not expect that endpoint or its health heuristic to prove three-process quorum membership.

## Configuration

The application loads `.env.local`, then `.env`; exported process values also apply.

| Variable                                       | Default                                                    | Meaning                                                                               |
| ---------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `NODE_ID`                                      | `node-1`                                                   | Unique Raft identity; export it explicitly so scenario services use the same identity |
| `CLUSTER_ID`                                   | `playground-cluster`                                       | Peer discovery and transport cluster                                                  |
| `HTTP_PORT`                                    | `3001`                                                     | Nest HTTP and Socket.IO port                                                          |
| `REDIS_HOST`, `REDIS_PORT`                     | `localhost`, `6379`                                        | Core Redis connection                                                                 |
| `REDIS_DB`, `REDIS_PASSWORD`                   | `0`, unset                                                 | Logical database and optional authentication                                          |
| `RAFT_DATA_DIR`                                | Per-node `data/<NODE_ID>` relative to compiled application | Local WAL/snapshot directory; never share between nodes                               |
| `ELECTION_MIN_TIMEOUT`, `ELECTION_MAX_TIMEOUT` | `300`, `500`                                               | Election timeout range, milliseconds                                                  |
| `HEARTBEAT_INTERVAL`                           | `150`                                                      | Heartbeat interval, milliseconds                                                      |
| `ENABLE_CORS`                                  | Disabled                                                   | Set exactly `true` to enable HTTP CORS                                                |
| `ALLOWED_ORIGINS`                              | Reflects the requesting origin when unset                  | Comma-separated HTTP origins when CORS is enabled; configure an explicit list         |
| `INTERACTIVE_MODE`                             | Disabled                                                   | Set exactly `true` to show the built-in terminal prompt                               |

This application does not configure a Redis persistence `keyPrefix`. Changing `CLUSTER_ID` alone does **not** isolate all persisted node keys. Use separate Redis instances/databases for unrelated experiments, unique node IDs, and independent data directories. Do not reuse a database containing another cluster's state.

No application authentication or authorization guard is installed by default. `owner`, `workerId`, and `playerId` are request values, not authenticated identities. Run the playground on a trusted development machine.

## HTTP conventions and current validation behavior

Send JSON bodies with `Content-Type: application/json`. Dates in HTTP responses are ISO strings. Reads inspect local application state without a linearizable-read barrier. Writes generally require the leader; a follower returns a 400 error identifying the known leader instead of forwarding the request.

The application validates request bodies before calling services. For example, send this request to a leader.

```bash
curl -i "$API/cache/readme:greeting" \
  -H 'Content-Type: application/json' \
  -d '{"value":"hello","ttl":60}'
```

A valid request uses a non-null JSON value and an optional positive integer TTL in seconds. Expect HTTP 201. Adding an undeclared field or using a zero TTL produces HTTP 400. Task priority is an integer from 0 to 3. Retry counts are non-negative integers. Game positions require numeric x and y coordinates.

The playground supplies an application state machine. Cache operations apply through the committed log, and cache snapshots preserve versions and expiration times. A local read may lag the leader.

Several Swagger success annotations differ from runtime defaults. Tables below use Nest's actual handler status: a POST without `@HttpCode` returns 201; a DELETE without it returns 200.

## Cluster API

| Method and path             | Body                                   | Success response                                                         |
| --------------------------- | -------------------------------------- | ------------------------------------------------------------------------ |
| `GET /cluster`              | —                                      | `{ clusterId, nodes, leaderId, term, commitIndex, lastApplied }`         |
| `GET /cluster/nodes`        | —                                      | Locally registered node summaries                                        |
| `GET /cluster/nodes/:id`    | —                                      | `{ found: true, node }`, or `{ found: false, node: null }` with HTTP 200 |
| `GET /cluster/leader`       | —                                      | `{ hasLeader, leader }`                                                  |
| `GET /cluster/health`       | —                                      | `{ healthy, hasLeader, nodeCount, minimumNodes: 3, status }`             |
| `POST /cluster/nodes`       | `{ nodeId: string, endpoint: string }` | 201, `{ success: true, nodeId }`                                         |
| `DELETE /cluster/nodes/:id` | —                                      | 200, `{ success: true }`                                                 |

A node summary has `id`, `state`, `isLeader`, `endpoint`, `lastSeen`, and `status`. Remote states may be `unknown`. `lastSeen` is generated when the request is handled, not a measured heartbeat timestamp; generated endpoints can differ from actual HTTP ports. The cluster's `term`, `commitIndex`, and `lastApplied` fields are currently hardcoded to zero.

**Add/remove only change an endpoint map and emit application events. They do not call Raft membership reconfiguration, launch a process, or stop a node.** Use the core membership API when implementing actual membership changes.

## Cache API

`value` accepts JSON. `ttl` is optional and measured in **seconds**; omit it for no expiry. Use positive TTLs. Expiration uses the command timestamp. Reads hide expired values, and the leader proposes removal every ten seconds. An older expiry command cannot remove a newer value with a later deadline.

| Method and path      | Body / query                      | Success response                                                                      |
| -------------------- | --------------------------------- | ------------------------------------------------------------------------------------- |
| `POST /cache/:key`   | `{ value: any, ttl?: number }`    | 201, `{ success: true, key }`                                                         |
| `GET /cache/:key`    | —                                 | 200, `{ found, value }`; absent value is `null`                                       |
| `DELETE /cache/:key` | —                                 | 204, empty body                                                                       |
| `DELETE /cache/all`  | —                                 | 204, clears all cache entries                                                         |
| `GET /cache/keys`    | Optional `pattern`, e.g. `user:*` | 200, key array                                                                        |
| `GET /cache/size`    | —                                 | 200, `{ size }`                                                                       |
| `GET /cache/stats`   | —                                 | Node/leader identity, size, memory estimate, expiry/TTL counts, oldest/newest entries |

Reserve route names `stats`, `keys`, `size`, and `all` rather than using them as application keys. The intended flow is set → read → list → delete → verify `found: false`. A `null` value is not a useful way to distinguish presence because the read wrapper uses null to represent absence.

```bash
curl -sS "$API/cache/readme:greeting"
curl -sS --get "$API/cache/keys" --data-urlencode 'pattern=readme:*'
curl -sS "$API/cache/size"
```

## Task queue API

Priority values: `LOW=0`, `NORMAL=1`, `HIGH=2`, `CRITICAL=3`. Creation defaults to priority 1 and `maxRetries: 3`. Status strings are `PENDING`, `ASSIGNED`, `PROCESSING`, `COMPLETED`, `FAILED`, and `CANCELLED`.

| Method and path                | JSON body                                                                | Success response                                                           |
| ------------------------------ | ------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `POST /tasks`                  | `{ type: string, payload: any, priority?: number, maxRetries?: number }` | 201, task object                                                           |
| `GET /tasks/:id`               | —                                                                        | `{ found, task }`; missing task is `null`, HTTP 200                        |
| `GET /tasks/status/:status`    | —                                                                        | Tasks with the given uppercase status                                      |
| `GET /tasks/worker/:workerId`  | —                                                                        | Tasks assigned to that worker                                              |
| `POST /tasks/assign/:workerId` | —                                                                        | 201, `{ assigned, task }`; `task: null` when none is pending               |
| `PUT /tasks/:id/status`        | `{ status: string, workerId: string }`                                   | 200, `{ success: true }`                                                   |
| `POST /tasks/:id/complete`     | `{ workerId: string, result: any }`                                      | 201, `{ success: true }`                                                   |
| `POST /tasks/:id/fail`         | `{ workerId: string, error: string }`                                    | 201, `{ success: true }`                                                   |
| `DELETE /tasks/:id`            | —                                                                        | 204, cancels the task                                                      |
| `GET /tasks/stats`             | —                                                                        | `totalTasks`, `tasksByStatus`, `tasksByType`, `workerStats`, node identity |

A task contains `id`, `type`, `payload`, `priority`, `status`, `retries`, `maxRetries`, `createdAt`, and `updatedAt`. Later states can add `assignedTo`, `startedAt`, `completedAt`, `failedAt`, `result`, and `error`.

The intended worker sequence is create → assign next pending task → mark `PROCESSING` → complete or fail. Assignment chooses the highest pending priority. Failure requeues while retries remain, then marks the task failed. This package does not execute arbitrary task payloads: a worker application must perform the work. Task replay restores dates and indexes. Workers still need idempotent handlers for external effects.

Example creation body

```json
{
  "type": "send-report",
  "payload": { "reportId": "r-42" },
  "priority": 2,
  "maxRetries": 3
}
```

```bash
curl -sS "$API/tasks/status/PENDING"
curl -sS "$API/tasks/worker/worker-1"
curl -sS "$API/tasks/stats"
```

## Lock API

`resource` is the lock key; `owner` identifies its caller. `ttl` is in **seconds**, not milliseconds. Omit it for no expiry. Metadata can be any JSON value.

| Method and path              | JSON body                                         | Success response                                                         |
| ---------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------ |
| `POST /locks/:resource`      | `{ owner: string, ttl?: number, metadata?: any }` | 201, lock object                                                         |
| `PUT /locks/:resource/renew` | `{ owner: string, ttl?: number }`                 | 200, updated lock                                                        |
| `DELETE /locks/:resource`    | `{ owner: string }`                               | 204, empty body                                                          |
| `GET /locks/:resource`       | —                                                 | `{ found, lock }`; absent/expired lock is `null`                         |
| `GET /locks`                 | —                                                 | Active locks                                                             |
| `GET /locks/owner/:owner`    | —                                                 | Active locks for an owner                                                |
| `GET /locks/stats`           | —                                                 | Active/expired/total counts, per-owner counts, oldest/most-renewed locks |

A lock has `resource`, `owner`, `acquisitionId`, `acquiredAt`, optional `expiresAt`, optional `ttl`/`metadata`, and `renewCount`. An existing active lock produces 409; missing locks or mismatched owners in release/renew produce 400. Reserve `stats` as a resource name.

Intended acquisition body:

```json
{ "owner": "worker-1", "ttl": 30, "metadata": { "jobId": "job-42" } }
```

The intended flow is acquire → verify ownership → do work → renew if needed → release with the same owner. Release requires a JSON body even though its method is DELETE. Use fencing at external resources. The demo lock has no fencing token.

## Game API

Game states are `WAITING`, `STARTING`, `IN_PROGRESS`, `PAUSED`, and `FINISHED`. New games default to four players and empty settings. Starting requires a waiting game with at least two players. Joining is allowed while waiting or in progress, subject to capacity and a player not already belonging to a game.

| Method and path                   | JSON body                                                                  | Success response                                                 |
| --------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `POST /games`                     | `{ name: string, maxPlayers?: number, settings?: any }`                    | 201, `{ id, name, state, maxPlayers, createdAt }`                |
| `GET /games`                      | —                                                                          | Active-game summaries with `playerCount`; finished games omitted |
| `GET /games/:id`                  | —                                                                          | `{ found, game }`; HTTP 200 with `game: null` when absent        |
| `GET /games/player/:playerId`     | —                                                                          | `{ found, game }` for the player's current game                  |
| `POST /games/:id/join`            | `{ playerId: string, playerName: string }`                                 | 201, player object                                               |
| `POST /games/:id/leave/:playerId` | —                                                                          | 204, empty body                                                  |
| `POST /games/:id/start`           | —                                                                          | 201, `{ success: true }`                                         |
| `PUT /games/:id/player/:playerId` | `{ position?: { x: number, y: number }, health?: number, score?: number }` | 200, `{ success: true }`                                         |
| `PUT /games/:id/world`            | `{ objects?: any[], powerups?: any[], events?: any[], time?: number }`     | 200, `{ success: true }`                                         |
| `POST /games/:id/finish`          | `{ winnerId?: string }`                                                    | 201, `{ success: true }`                                         |
| `GET /games/stats`                | —                                                                          | Game-state/player counts and duration/popularity summaries       |

Detailed games include `players` as a JSON array, `settings`, `worldState`, and optional start/finish/winner fields. A player has `id`, `name`, `score`, `position`, `health`, `joinedAt`, `lastSeen`, and `isActive`. Initial score is 0 and health is 100.

Intended flow: create a game → join two players → start → update players/world → finish. Missing games in join/start produce 404. Invalid state, capacity, or insufficient players produce 400.

## Monitoring API

All routes below use GET and return JSON with HTTP 200 unless marked otherwise.

| Path                                     | Result                                                                                      |
| ---------------------------------------- | ------------------------------------------------------------------------------------------- |
| `/monitoring/health`                     | `nodeId`, `status`, `isLeader`, `state`, `lastHeartbeat`, uptime in ms, process memory, CPU |
| `/monitoring/cluster/health`             | Leader/node counts, health buckets and election count                                       |
| `/monitoring/raft/metrics`               | `logIndex`, `commitIndex`, `term`, applied/pending counts and replication lag               |
| `/monitoring/app/metrics`                | `cache`, `tasks`, `locks`, and `games` metric groups                                        |
| `/monitoring/metrics`                    | Prometheus text, not JSON                                                                   |
| `/monitoring/history/metrics?minutes=60` | In-memory metric samples; default 60 minutes                                                |
| `/monitoring/history/events?limit=100`   | Event history; default limit 100                                                            |
| `/monitoring/history/alerts?limit=50`    | Alert history; default limit 50                                                             |
| `/monitoring/dashboard`                  | Combined health, Raft/app metrics, and recent history                                       |

Use positive integers for history query values. HTTP success does not imply `healthy: true`.

Log and application indexes come directly from the node. Leaders report replication lag by peer ID. Followers report their last leader contact when available. Cluster health requires a running local node, a known leader and live local or recently observed remote voters. Discovery freshness cannot prove quorum. Cache and lock counters are local Prometheus totals. Task throughput is completions per minute since startup, and game counts cover retained games. Process memory and CPU are shared by all nodes in the process.

```bash
curl -sS "$API/monitoring/health"
curl -sS "$API/monitoring/history/events?limit=20"
curl -sS "$API/monitoring/metrics"
```

## Socket.IO clients

These endpoints use **Socket.IO**, not plain WebSocket frames or SSE. The server shares the HTTP port. In a separate client project:

```bash
bun init -y
bun add socket.io-client
```

Save as `monitor.ts`, then run `bun monitor.ts`:

```typescript
import { io } from "socket.io-client";

const socket = io(
  `${process.env.API_URL ?? "http://127.0.0.1:3001"}/monitoring`,
);
socket.on("connect", () => socket.emit("request_dashboard"));
socket.on("initial_data", (data) => console.log("Initial:", data));
socket.on("dashboard_data", (data) => console.log("Dashboard:", data));
socket.on("realtime_update", (data) => console.log("Update:", data));
socket.on("connect_error", (error) => console.error(error.message));
setTimeout(() => socket.disconnect(), 12_000);
```

### `/monitoring` messages

| Direction       | Event                          | Payload / behavior                                                            |
| --------------- | ------------------------------ | ----------------------------------------------------------------------------- |
| Client → server | `request_dashboard`            | No payload; returns `dashboard_data`                                          |
| Client → server | `request_metrics`              | No payload; returns `metrics_update` with `nodeHealth` and `appMetrics`       |
| Server → client | `initial_data`                 | Initial dashboard data on connection                                          |
| Server → client | `realtime_update`              | About every 5 seconds: timestamp, node health, cluster health and app metrics |
| Server → client | `event`, `alert`, `raft_event` | Observed application/monitoring events when available                         |

### `/game` messages

Connect to the `/game` namespace with the same `io` API. A connection receives `games_list`.

| Client event      | Payload                                    | Reply / broadcast                                                                                |
| ----------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `join_game`       | `{ gameId, playerId, playerName }`         | `joined_game: { player, gameId }`, then `game_state`; other room members receive `player_joined` |
| `leave_game`      | `{ gameId, playerId }`                     | `left_game: { gameId }`                                                                          |
| `update_position` | `{ gameId, playerId, position: { x, y } }` | Other room members receive `player_moved`                                                        |
| `player_action`   | `{ gameId, playerId, action, params? }`    | Room broadcast for `attack`, `defend`, or `use_item`                                             |

Errors are emitted as `error: { message }`. The gateway also forwards `game_created`, `game_started`, `player_joined`, `player_left`, `player_updated`, `world_updated`, and `game_finished` application events when delivered. Disconnecting a client attempts to leave its tracked game.

`player_action` broadcasts are not committed game-state updates. Game mutations still depend on a running leader and correctly applied records; using Socket.IO does not repair the HTTP/state-machine limitations.

## Optional adaptive-consensus module

The default `AppModule` does **not** import `AdaptiveConsensusModule`, so these routes initially return 404. To explore it, add this import to the application module and add `AdaptiveConsensusModule` to its existing `imports` array, then rebuild/restart:

```typescript
import { AdaptiveConsensusModule } from "./scenarios/adaptive-consensus/adaptive-consensus.module";
// Add AdaptiveConsensusModule to the existing @Module({ imports: [...] }).
```

The core `RaftModule` and existing shared/event providers must remain registered. The adaptive service starts disabled unless configured. Its HTTP prefix is `/adaptive-consensus`.

| Method and suffix          | Request                                             | Result                                                                            |
| -------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------- |
| `GET /status`              | —                                                   | `{ enabled, configuration, summary }`                                             |
| `PUT /configuration`       | Partial configuration object                        | `{ success, message, newConfiguration }`                                          |
| `GET /parameters`          | —                                                   | Node-ID-to-parameters map                                                         |
| `GET /parameters/:nodeId`  | —                                                   | `{ nodeId, parameters, lastUpdated, adaptationCount }`; unavailable node → 404    |
| `GET /statistics`          | Optional `detailed` query                           | Summary or full statistics keyed by node ID                                       |
| `GET /statistics/:nodeId`  | —                                                   | Adaptation count, score, recent history and effectiveness; unavailable node → 404 |
| `GET /performance`         | —                                                   | `{ cluster, nodes, timestamp }`                                                   |
| `POST /adapt/:nodeId`      | Optional `{ reason?: string, immediate?: boolean }` | 201, trigger result; missing/disabled node → 404                                  |
| `POST /adapt`              | Same optional body                                  | 201, result with `affectedNodes`                                                  |
| `DELETE /learning/:nodeId` | —                                                   | 200, reset result                                                                 |
| `DELETE /learning`         | —                                                   | 200, reset result with `affectedNodes`                                            |

Configuration fields are `enabled`, `adaptationInterval`, `latencyThreshold`, `throughputThreshold`, `learningRate`, `minElectionTimeout`, `maxElectionTimeout`, `minHeartbeatInterval`, `maxHeartbeatInterval`, `networkQualityWeight`, `throughputWeight`, `stabilityWeight`, and `performanceDegradationThreshold`. Timeouts/intervals/latency use milliseconds; throughput uses operations per second. The [Nest package reference](../README.md#adaptiveconsensusservice) lists every default and service method.

Use learning rate in `[0,1]`, minimums below maximums, and scoring weights summing to 1. The service applies validated timing settings to running nodes. Simulation inputs remain separate from observed metrics. The force request's `reason` and `immediate` fields are logged; `immediate` does not select a different execution mode.

Its Socket.IO namespace is `/adaptive-consensus`:

| Client event             | Payload                                         | Server reply                                          |
| ------------------------ | ----------------------------------------------- | ----------------------------------------------------- |
| `subscribe-node`         | Node ID string                                  | `node-state` containing node ID, parameters and stats |
| `unsubscribe-node`       | Node ID string                                  | Leaves that node's subscription room                  |
| `get-performance-report` | None                                            | `performance-report`                                  |
| `start-simulation`       | `{ scenarioId: string, customConfig?: object }` | `simulation-started` or `simulation-error`            |
| `stop-simulation`        | None                                            | `simulation-stopped` with results                     |
| `force-adaptation`       | Optional node ID string                         | `adaptation-forced` or `adaptation-error`             |

Built-in `scenarioId` values are `network-degradation` (300 seconds), `load-spike` (240 seconds), and `learning-effectiveness` (600 seconds). For example, send `socket.emit("start-simulation", { scenarioId: "network-degradation" })` to this namespace. Only one simulation can run at a time; omit `customConfig` to use its built-in phases.

Connections receive `initial-state`; broadcasts include `parameters-changed`, `cluster-update`, `cycle-completed`, `performance-update`, `performance-alert`, `simulation-phase-update`, `simulation-completed`, `network-conditions-update`, `load-pattern-update`, and `cluster-status`. Simulation measurements remain experimental and must not be interpreted as actual network fault injection without independent verification.

## CLI and package commands

Enable the built-in prompt in the normal application process:

```bash
INTERACTIVE_MODE=true bun run start:prod
```

| Prompt command                                 | Behavior                                                             |
| ---------------------------------------------- | -------------------------------------------------------------------- |
| `help`, `status`, `nodes`, `leader`, `metrics` | Show commands and local diagnostic information                       |
| `scenario list`                                | List cache, queue, lock, game and monitor examples                   |
| `scenario info cache`                          | Describe one scenario; replace `cache` with its name                 |
| `scenario test cache`                          | Run the CLI's demonstration sequence; not a data-integrity assertion |
| `election`, `step-down`                        | Print placeholder messages; do not change consensus                  |
| `clear`, `exit`, `quit`                        | Clear the terminal or exit                                           |

| Package command                                       | Purpose                                             |
| ----------------------------------------------------- | --------------------------------------------------- |
| `bun run build`                                       | Compile TypeScript and Nest injection metadata      |
| `bun run start:prod`                                  | Run compiled application with Bun                   |
| `bun run start` / `bun run start:dev`                 | Nest watch mode using Bun                           |
| `bun run start:node1` / `start:node2` / `start:node3` | Single configured node on ports 3001/3002/3003      |
| `bun run start:cluster`                               | Run all three configured node processes             |
| `bun run test`                                        | Integration/data-integrity tests using Docker Redis |

Legacy `start:dashboard` and `start:cli` target missing entry points; `start:monitoring` depends on the former. `test:load` and `test:chaos` also refer to files absent from this checkout. Use the normal application prompt and the maintained Observatory instead of those scripts. Do not interpret these script names as working features.

## Troubleshooting and tests

| Symptom                                        | Meaning / action                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------------------- |
| Constructor dependency is undefined            | Build with the TypeScript compiler and run the compiled app with Bun            |
| Redis connection fails                         | Check exported host/port and the dedicated Redis container                      |
| `property ... should not exist` | Remove unknown fields from the request body. |
| A local read is empty | Check the node, applied index and expiration time. |
| Node count remains 1 with three processes      | Engine registry is process-local; this endpoint is not global membership        |
| Health endpoints disagree                      | Check local registration and the running nodes                               |
| Adaptive routes return 404                     | Module is not imported by the default application                               |
| A date method fails during replay              | JSON persistence does not restore `Date` instances automatically                |

```bash
# From this playground; requires Docker for its isolated Redis fixture.
bun run build
bun run test
```

See [Phase 0 regression checks](../../../docs/phase-0.md) for request validation, application replay, monitoring and adaptive configuration coverage.

## License

[MIT](../../../LICENCE) · [Ali Torki](https://github.com/ali-master)
