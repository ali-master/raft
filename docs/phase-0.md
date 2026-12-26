# Phase 0 — Correctness and recovery

The [audit](raft-spec-audit.md) describes the original failures. The sections below document changes and regression checks. Run commands from the workspace root with Bun and Docker available. The integration suite uses disposable Redis instances.

## Verification and limits

Run these commands from the workspace root with Bun and Docker. Build the core before loading its consumers. The SDK integration suite generates a temporary client from the running local server without modifying its published package.

| Command | Phase 0 result |
| --- | --- |
| `bun run build` | Workspace build passed. The SDK build is conditional on local generation. |
| `bun run test:types` and `bun run lint` | Passed for all configured packages |
| `bun run --cwd packages/raft test run` | 242 tests |
| `bun run --cwd packages/nest test run` | 64 tests |
| `bun run --cwd packages/nest/playground test` | 31 tests |
| `bun run --cwd packages/kv-server test run` | 38 tests |
| `bun run --cwd packages/raft/playground test` | 22 tests |

The tests exercise local processes, disposable Redis, isolated directories and injected failures. They do not simulate physical power loss or independent production hosts. Back up Redis and per-node files together. Rehearse restore with a copy and retain old binaries and data during upgrade. Legacy KV data requires [explicit migration](../packages/kv-server/README.md#redis-prefix-migration). Older binaries cannot load new snapshot headers.

## R1 — Persistent Redis keys

Raft writes term, vote, commit progress and log entries with Redis SET, without an expiration. The legacy redis.ttl option has no effect on these writes. Discovery and response keys retain their independent lifetimes.

Before upgrading, back up each node and inspect its exact state and log keys. Existing timers survive until the key is rewritten. Use Redis PERSIST on verified, still-present consensus keys before their deadlines. If any entries have expired, recover from a verified copy before rejoining the cluster. Configure Redis persistence and avoid eviction. Plan capacity for log retention until compaction.

Run `bun run --cwd packages/raft test run test/core/raft-log.spec.ts test/integration/spec-compliance.spec.ts -t "does not expire|appendEntry"`. The integration check sets a one-second TTL and verifies Redis reports -1 for both key types.

## R2 — Restart with a missing Redis state key

Startup uses the highest recorded term and commit index from Redis and the local WAL. A vote belongs only to its own term. Conflicting votes in the same term stop startup. The node replays committed entries into the state machine before elections begin. Preserve the node's original data directory and identity. An empty WAL cannot reconstruct missing entries.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts -t "recovers term"`. After a clean stop the fixture deletes only its Redis keys, restarts from disk, checks application replay and rejects a second vote in term 7.

## R3 — Startup validation

Only a missing Redis state key allows initial boot without Redis hard state. Empty or malformed JSON, invalid counters, malformed votes and invalid peer lists stop startup. Redis log reads and WAL recovery errors propagate to the caller. Keep the failed node offline, preserve the original files and repair the backing store or restore a consistent backup before retrying.

Run `bun run --cwd packages/raft test run test/core/raft-log.spec.ts test/integration/spec-compliance.spec.ts -t "rejects corrupt|loadFromStorage"` for malformed state, normal log loading and failure propagation.

## R4 — Snapshot errors

Await `createSnapshot()` to observe errors from the state machine, filesystem or log. A failed operation can be retried. The node records the new snapshot as current after WAL registration and log truncation. Automatic snapshots run after commitment, so their errors are logged and do not change the result of the write. Monitor snapshot failures and free disk space before retrying.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts -t "reports snapshot|automatic snapshotting"` to check manual failure, retry and automatic failure after commit.

## R5 — Follower replication ordering

AppendEntries may wait during a term transition. Followers serialize the log update with snapshot installation and state-machine application, check the term and role after asynchronous work and refuse to replace a committed entry from a different term. A failed response reports the current term. A sender observing a newer term must step down.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts -t "old AppendEntries|committed prefix"`. One request pauses during discovery while a newer term commits. A second test attempts to replace committed history with a higher-term entry.

## R6 — Concurrent membership requests

The leader reserves the transition before the first asynchronous append. A second request fails without entering the log. The reservation ends on success or error. A joint configuration still blocks new requests if the transition was interrupted. Inspect the active configuration before retrying.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts -t "serializes concurrent"` to verify one accepted request, one rejection, a single joint record and a successful subsequent request.

## R7 — Snapshot boundaries

A matching index and term permit retention of later entries. A conflicting boundary discards the old suffix. A snapshot record carries the discard decision so recovery still works after the boundary entry has been pruned. Older records fall back to comparing the available boundary term. Later log records replay normally.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts test/persistence/wal-recovery.spec.ts -t "WAL suffix|recover from snapshot"`. Both boundary cases check the last index before and after restart and the restored application data.

## R8 — Voting before configuration commit

The voting configuration follows the latest configuration entry in the local log, including a pending joint or final entry. Redis stores the applied configuration separately. On restart or log replacement, the node discovers the latest unapplied configuration again. Replacing the pending entry restores the previous membership. Peer lists must contain unique nonempty IDs. Snapshot-only recovery of membership requires separate handling.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts -t "latest received|serializes concurrent"` for pending voters, restart, invalid payload rejection and rollback. Run `bun run --cwd packages/raft test run test/membership.spec.ts` for cluster transitions.

## R9 — WAL compaction

The WAL size limit triggers a compaction attempt. The engine flushes pending entries and requires a snapshot marker with accessible file data or inline bytes. It removes only complete inactive segments containing log entries covered by that snapshot. Mixed segments, votes, commit metadata, newer entries and the active segment remain. The size limit is a soft threshold. Monitor available space because metadata-heavy segments may prevent reclamation.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts test/persistence/` to exercise all nine original core cases and WAL regressions. Compaction tests reopen the WAL with no snapshot and with a snapshot covering half of the log, then verify the vote, term and exact remaining indices.

## WAL corruption detection

Startup and compaction reject unreadable segments, missing or inconsistent metadata, malformed records, byte-count mismatches and invalid checksums when checksums are enabled. Preserve the affected data directory for diagnosis. If the file and sidecar cannot be restored as a consistent pair, rebuild from a verified peer or backup. A crash between writes may leave an inconsistent pair and require recovery.

Run `bun run --cwd packages/raft test run test/persistence/wal-engine.spec.ts`. The tests reopen a modified file, malformed JSON, a truncated segment and a segment with a missing metadata file.

## Write acknowledgement and failure handling

RaftLog uses immediate WAL flushes. A single queue orders record writes, file synchronization, metadata replacement and segment rotation. The queue advances only after the record and its metadata are written. After an ambiguous I/O failure, subsequent flushes on that instance reject. Stop the node and inspect its files before reopening. Direct WALEngine consumers can still select a buffered interval and explicitly await sync or close.

Run `bun run --cwd packages/raft test run test/persistence/ test/core/raft-log.spec.ts test/integration/spec-compliance.spec.ts`. Tests include ten concurrent writes read back before closing the writer and simulated loss of the backing directory. File synchronization can increase write latency. These tests do not establish power-loss safety for directory entries, Redis or the underlying device.

## NestJS event delivery

Nest binds providers and controllers at module initialization and removes the event listener at shutdown. The bridge sends the structured core envelope to handlers registered for its type. OnLogCommitted observes LOG_APPLIED, including replay. OnLogReplicated observes the original append-time notification. Observer side effects must tolerate replay. See the [Nest event reference](../packages/nest/README.md#events-and-decorators).

Build with `bun run --cwd packages/raft build` and `bun run --cwd packages/nest build`. Run `bun run --cwd packages/nest test run` and `bun run --cwd packages/nest/playground test -t "delivers actual"`. The integration probe observes an election and exactly one new application event for its proposed command.

## Test isolation

The core test fixture requires a disposable Redis container. Failed startup stops the suite before setting connection variables. A failed readiness probe disconnects and stops the container. A Docker port binding or Redis protocol error is an infrastructure failure. Inspect the container runtime before rerunning.

Run `bun run --cwd packages/raft test run test/integration/redis-testcontainer.spec.ts test/integration/cluster.spec.ts` for fixture cleanup and real three-node cluster tests.

## NestJS application state

Pass a state machine through synchronous or asynchronous module options. The provider passes the object directly to the core engine and keeps it out of the node configuration. The [example module](../packages/nest/README.md#use-your-own-state-machine) injects state through a separate provider.

Run `bun run --cwd packages/nest test run test/integration/raft-runtime.spec.ts`. The test writes through a synchronous module, snapshots, shuts down, clears application data and restores into a freshly initialized asynchronous module.

## Playground cache

The playground supplies its own state machine through the async module factory. It resolves scenario services at apply time, after dependency injection. JSON snapshots preserve cache data, version counters and absolute deadlines. Expiration uses the proposal timestamp and a replicated removal command. Reads hide expired values without mutating replica state. Shutdown cancels the leader's expiration timer.

Run `bun run --cwd packages/nest/playground build` and `bun run --cwd packages/nest/playground test -t "cache|delivers actual"`. The fixture checks one application, readback, deletion, snapshot restoration, elapsed TTL and delayed expiration after replacement.

## Playground locks

Acquisition includes a unique ID generated before proposal. The state machine arbitrates competing acquisitions in log order, checks the owner and acquisition ID on renewal and release, and computes deadlines from the replicated timestamp. Snapshot restoration rebuilds the owner index. The ID correlates a proposal with its result. External resources still require a separately enforced fencing protocol.

Run `bun run --cwd packages/nest/playground test -t "ownership|concurrent lock"` to check readback, concurrent claims, renewal, early expiration, release and snapshot restoration.

## Playground queue

The queue applies commands after commitment and admits an assignment only while its task is pending. A proposal ID identifies the winning claim. Task timestamps use replicated values, and JSON input is decoded into Date instances. Restoration rebuilds worker and status indexes. Completion and failure counters use the registered node and status labels.

Run `bun run --cwd packages/nest/playground test -t "task|queue"` to race two workers, complete the task, restore the assignment and verify JSON date handling.

## Playground games

The game service checks membership and capacity during committed application. Join IDs distinguish concurrent attempts. Snapshots encode player maps as arrays and restore the active membership index, player dates and game dates. Archived games cannot remove a player's newer membership during cleanup.

Run `bun run --cwd packages/nest/playground test -t "created game"`. Two players contend for one remaining slot. The test removes a player and restores both the game and its reverse lookup from a snapshot.

## Playground monitoring

The monitoring service reads term, log progress, application progress and leader replication lag from the node. Cluster health uses running local members and the configured discovery timeout for remote observations. It requires a leader. Application counters come from the registry and scenario state. Module shutdown clears timer and event subscriptions.

Rebuild the core and run `bun run --cwd packages/nest/playground test -t "reports the actual Raft term|stopped cluster"`. Checks cover the elected node, a committed command, a measured cache miss and shutdown.

## Adaptive timing bounds

The algorithm clamps both endpoints after smoothing, keeps a nonempty interval and bounds heartbeats below the lower election timeout. The Nest service rejects invalid intervals or learning rates before replacing running algorithms. Changing settings restarts enabled algorithms and clears their history.

Rebuild the core and Nest packages. Run `bun run --cwd packages/nest/playground test -t "configured bounds|inverted adaptive"` with learning rates 0.1 and 1, plus an invalid update.

## Adaptive telemetry

Each node records completed AppendEntries round trips, transport failures, successful local proposals and leader elections. A sampling window reports mean latency, population standard deviation, successful proposals per second and mean proposal time through local application. The legacy packetLoss field uses the RPC failure fraction. It cannot measure individual network packets. An idle window without a successful RPC is skipped. Nest publishes a cycle only when a sample exists and uses recorded scores in trends.

Run `bun run --cwd packages/nest/playground test -t "measures latency|configured bounds"` after rebuilding both libraries. Controlled measurements verify mean latency, jitter, failure ratio and window reset.

## Adaptive runtime settings

Enabled Nest algorithms update the corresponding node before notifying observers. The node validates positive integer intervals and batch sizes, then resets the timer for its current role. AppendEntries respects the batch limit and uses the configured replication timeout in milliseconds. The last settings persist in memory when adaptation stops. Restarting uses the supplied bootstrap configuration.

Run `bun run --cwd packages/nest/playground test -t "applies adaptive"` after rebuilding both libraries. Verify the four runtime fields and rejection of an invalid batch without mutating the node.

## Adaptive import

Import checks node IDs and all parameter sets against the proposed service bounds before updating the service. Nodes must exist and adaptation must be enabled. Application copies the supplied settings so later mutation of the caller's object cannot change the active interval.

Rebuild both packages and run `bun run --cwd packages/nest/playground test`. The import regression verifies both live and reported election intervals, rejects a negative timeout without changing settings and checks that input objects remain independent.

## KV health

The KV indicator sends PING over the state machine's existing Redis connection. It performs no application write or deletion. A successful response confirms connectivity only.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts -t "health check"`. A user value under the former probe key survives and the commit index remains unchanged.

## KV HTTP validation

The POST body uses class-validator and the existing global Nest whitelist. Values must be strings. Missing fields, numeric values, nulls, objects and extra properties fail with 400 before encryption and consensus.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts -t "invalid HTTP|Unicode values"`. The checks cover Unicode, no invalid key creation and no advance of the commit index on validation errors.

## Generated KV client

Generate against the running server after upgrading. The SDK workspace tracks generator settings and leaves output local. A present value uses text/plain, absence uses JSON null and listing returns a JSON string array. POST requires a string value and rejects extra fields. Successful writes and deletes have no body.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts -t SDK` with Docker. It generates and compiles a fresh client, checks the schema, and exercises writes, reads, missing keys and listing over HTTP with validators enabled.

## KV storage and restore

Each cluster and node pair now owns a Redis hash. HKEYS and HGETALL read only that hash. Restore validates all fields, builds a separate hash in batches and renames it over the old one. Empty snapshots delete only the owned hash. A crash during staging can leave an unused restore key. Use a single standalone Redis database for the atomic rename.

This is a storage layout change. See [migration instructions](../packages/kv-server/README.md) before upgrading. Unscoped legacy snapshots with contents are rejected. No raw application or unrelated keys are migrated or removed automatically.

Run `bun run --cwd packages/kv-server test run` with Docker. Tests cover two application prefixes in one database, arbitrary field names, replacement, invalid input, unrelated keys, real HTTP calls and generated client behavior.

## Voting configuration at the snapshot boundary

New .snap files have a RAFT1 header covering index, term, committed voting configuration and a SHA-256 integrity check over metadata and application bytes. InstallSnapshot sends configuration separately and keeps the original application bytes. Restoring a snapshot installs its configuration before the retained log suffix takes effect. Invalid metadata, checksum failures and application restore errors stop startup.

Legacy bare files and RPCs lack membership. They depend on the receiving node's persisted configuration. Preserve backups and generate a new snapshot while the original configuration is available before relying on snapshot-only recovery. Older binaries cannot read the new disk header.

Run `bun run --cwd packages/raft test run test/snapshot.spec.ts test/integration/spec-compliance.spec.ts`. Tests change membership after snapshot creation, transfer the earlier voter set, restore joint voters without Redis, and reject damaged data.

## InstallSnapshot reception

Offset zero starts or replaces a transfer. Each next chunk must match leader, term, snapshot boundary, voter configuration and next byte offset. The follower writes partial data to install.part and installs a complete buffer only on done. A process restart requires restarting at byte zero. A partial file may remain until the next transfer. The built-in sender still sends one complete buffer. Application restore requires memory for the whole snapshot.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts -t chunks`. The test rejects gaps, overlaps, a changed boundary and a changed sender, then verifies installation and restart.

## Missing snapshots and committed entries

WAL recovery preserves the commit index even when its local entries are missing. Startup checks the combined Redis, WAL and snapshot recovery result before campaigning. A missing compacted prefix, an older snapshot, or a commit index beyond the available tail stops startup. Restore a matching node backup before restarting. Never edit the watermark to hide a gap.

Run `bun run --cwd packages/raft test run test/persistence/wal-recovery.spec.ts test/integration/spec-compliance.spec.ts`. The tests remove a snapshot after compaction and exercise both low and high commit indices beyond a recovered tail.

## Interrupted membership transitions

After the leader applies its current-term no-op, heartbeat completion checks for an applied joint configuration without a pending final entry. The leader uses the same finalization routine as a client-initiated change. A reservation prevents concurrent finalizers. A leader outside the target set steps down after finalization.

Run `bun run --cwd packages/raft test run membership test/integration/spec-compliance.spec.ts`. Restart tests cover committed and uncommitted joint entries in a single-voter fixture, asserting a no-op followed by exactly one final configuration. The membership suite covers live multi-node changes.

## Workspace TypeScript compatibility

The core also compiles through the dashboard's stricter TypeScript configuration. Resettable state uses explicit undefined unions. The WAL searches backward for the latest snapshot without requiring Array.findLast.

Run `bun run test:types`, `bun run lint` and `bun run --cwd packages/raft test run test/persistence/wal-engine.spec.ts`.

## Playground request validation

The global validation pipe keeps its whitelist and rejects undeclared fields. Scenario controllers and cluster registration describe accepted fields with class-validator and Swagger metadata. Optional fields are skipped only when absent. Task and cache values require a defined payload. Position objects validate their nested coordinates.

Run `bun run --cwd packages/nest/playground test`. The request suite passes a valid example, malformed input and extra fields through the application pipe settings for each of 15 request types. These are validation tests, independent of routing and leadership.
