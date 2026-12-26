# Phase 1 — Core consensus

## Verification

Run the [workspace checks](phase-0.md#verification-and-limits) with a fresh build before testing the consuming packages. The Phase 1 run passed build, type checks, lint and 413 tests. Core covered 258 tests across 35 files. Nest passed 64, its playground 31, KV 38 and the dashboard 22. These include real local Redis clusters, controlled reordering of RPC results, and isolated recovery fixtures. Multi-host timing, sustained load, arbitrary partitions and physical power loss remain unverified.

New configuration fields are opt-in. Upgrade all members before using learner membership or lease reads. The existing `appendLog` API and direct application reads keep their behavior.

## ReadIndex

Call `await leader.readIndex()` before taking a consistent view of that node's state machine. The returned number is a lower bound for the applied position. Obtain the data after the barrier and use the application's own atomic read or snapshot for multiple fields.

```ts
const index = await leader.readIndex()
const value = counter.value
return { index, value }
```

A leader must first commit its current-term no-op. Each call probes voters with a fresh empty AppendEntries at the captured commit index. Weighted and joint quorum rules are shared with elections. The leader checks local application, membership and term again after replies. No log entry is proposed. An unavailable peer can delay completion until the transport timeout. On rejection, find the current leader and retry the entire read. Direct local reads still allow stale data.

Run `bun run --cwd packages/raft test run test/integration/playground-regressions.spec.ts -t ReadIndex`. A three-member cluster verifies the applied value after compaction, unchanged log length, follower rejection and loss of both followers.

## Check quorum

Set `checkQuorum: true` on all nodes to demote a leader that loses recent contact with a voting majority. The default is off for compatibility. Heartbeat ticks use the upper election timeout as both the initial grace period and the rolling window. Only current-term replication and snapshot responses count. A stale discovery registration cannot sustain leadership. A lagging voter can still confirm contact by rejecting an inconsistent prefix. Contacts are cleared on each election. Both majorities are required in joint consensus.

Run `bun run --cwd packages/raft test run test/integration/playground-regressions.spec.ts -t checkQuorum`. A three-voter cluster keeps leadership with one stopped follower, then steps down and rejects writes when both followers stop. Membership remains unchanged. This check is independent of the fresh ReadIndex barrier.

## Learners

Use `await leader.addLearner("node-4")` with a unique ID. Start that process with the current voter IDs in `peers` excluding its own ID, the same cluster ID and a fresh node directory. Never bootstrap a learner with an empty discovery-based voting list. The leader records learners in membership entries, Redis state and snapshots. Heartbeats send the log or a snapshot in the background. Existing voters can commit while the learner is offline.

Inspect `getLearners()` and `getReplicationLag()`. Only `getPeers()` returns voting members. Learners cannot campaign, vote or count towards either majority. Call `await leader.removeLearner(id)` to stop replication, then shut down the removed process. Upgrade all voters before introducing the optional learners field.

Run `bun run --cwd packages/raft test run test/integration/playground-regressions.spec.ts -t learners`. The test adds an offline learner, commits another write and brings the learner online through a snapshot and log suffix. It verifies voting and campaign exclusions and removes the learner.

## Learner promotion

Wait for the leader to report zero replication lag for the learner. Call `await leader.promoteLearner(id)`. The leader confirms the current log tail with an empty AppendEntries. A missing response, changed term, changed configuration or concurrent write can require a retry. The registered learner then joins the new voter set via joint consensus. Other learners remain non-voting. The ordinary membership API rejects a direct attempt to bypass the catch-up check.

Run `bun run --cwd packages/raft test run test/integration/playground-regressions.spec.ts -t learner`. The promotion test rejects premature admission without appending, verifies the joint membership entry and confirms subsequent replication to the promoted node. A two-voter cluster needs both voters to commit.

## Request deduplication

Use `new DeduplicatingStateMachine(inner)` on every member of a new cluster. Append `{ clientId: "worker-7", sequence: 1, command: 3 }` through a `RaftNode<ClientRequest<number>>`. Each client must persist a unique ID and increasing positive safe integers, send one operation at a time and retry with exactly the same ID, number and payload. The leader runs optional synchronous state-machine validation before appending.

A retry can occupy another log index. At application time each replica skips numbers less than or equal to that client's last successful number. The wrapper snapshots these numbers with the inner binary snapshot. It retains one number per client indefinitely. Limit client creation and authenticate IDs outside Raft. Reusing an ID or sending requests out of order can discard legitimate commands. Existing raw snapshots and command formats require migration before enabling the wrapper. External side effects still need idempotency.

Run `bun run --cwd packages/raft test run test/integration/deduplication.spec.ts`. Tests exercise concurrent proposals, invalid input before proposal, distinct clients, old retries after restart, application failure and malformed snapshots.

## Fast log backtracking

A follower missing the previous index responds with its first missing index. For a mismatched term it provides that term and its earliest retained index. The leader jumps to the end of the matching local term or the suggested start. Missing or invalid hints retain the one-index retry behavior. Hints never advance matchIndex or confirm commitment. Requests preceding the retained log still trigger snapshot transfer.

Run `bun run --cwd packages/raft test run test/core/raft-log.spec.ts test/integration/spec-compliance.spec.ts -t "conflicting term"`. Tests cover short logs, both term-match cases, an oversized hint, fallback and non-mutating rejection.

## Replication backpressure

Set `network.maxPendingEntries` to a positive integer to bound the number of log entries waiting for application. The option is disabled by default. A leader rejects the next application write before allocating a log entry when the difference between its last log index and last applied index reaches the limit. No-op and membership traffic can continue. A timeout alone does not release capacity. Retry with backoff and the same client sequence number.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts -t backpressure`. A stalled state machine at a limit of one blocks the second write without growing the log. Completing application admits the next request.

## Graceful node draining

Call `await node.drain(targetPeerId)` before maintenance. A leader stops admitting writes and configuration changes, waits for its existing log tail to apply, then confirms leadership transfer before stopping. Omitting the target selects a discovered voter with the highest known replication position. A single voter can drain without a transfer. Followers stop directly. A failed transfer rejects and releases the admission gate. Check the current role before sending new traffic.

Draining does not remove a voter. Maintain a live majority throughout maintenance and call `start()` to rejoin. A two-voter cluster loses write availability while either voter is down.

Run `bun run --cwd packages/raft test run test/integration/playground-regressions.spec.ts -t drains`. The test exercises failed target selection, write rejection during handover, writes on the new leader and convergence after restarting the drained member.

## Election priority

Configure `electionPriority` from zero to one per node. Zero keeps uniform random election delays. A higher value raises the random sample to the power of one plus the priority before mapping it into the configured millisecond range. At priority one, the median draw is a quarter of the range above the minimum. The existing pre-vote, log freshness and voting rules remain in effect. An explicit transfer still uses TimeoutNow. Priority is a preference and cannot ensure which node wins.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts -t priority` to check uniform and prioritized samples, endpoints and invalid values.

## Read consistency

Pass a synchronous function that captures a point-in-time application value. Keep asynchronous work outside the callback.

```ts
await node.read(() => counter.value)
await node.read(() => counter.value, { mode: "local" })
await node.read(() => counter.value, { mode: "bounded-stale", maxAgeMs: 200 })
```

The default linearizable policy runs ReadIndex for each call. Local reads work on any running replica and may be stale. Bounded-stale reads are leader-only. They can reuse a successful confirmation from the same term and configuration while the elapsed monotonic time since the probe began is below the requested bound. Zero requires a fresh barrier. Only use this optimization where the monotonic timer advances reliably. It permits stale values during the window, including after an undetected partition.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts -t "read consistency"`. It verifies role restrictions, callback results, barrier counts, expiry, invalid bounds and step-down.

## Replication pipelining

Set `network.batchSize` to an entry count and `network.pipelineDepth` to the number of concurrent requests per peer. Depth one retains sequential replication. A round sends consecutive slices of the retained log and waits for them before starting the next round. The leader checks confirmed boundaries, ignores late lower acknowledgements and permits backtracking only from the first still-current batch. Heartbeats and snapshot transfer remain single requests.

Each in-flight Redis response uses a connection. Start with a low depth and monitor connections, replication lag and timeout rates. A follower can reject a speculative batch that arrives before its predecessor. The next round retries from the confirmed position.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts -t pipeline`. Three requests are held simultaneously, then acknowledged in reverse order with a late first-batch failure. The confirmed tail remains intact.

## Leader leases

Experimental and disabled by default. Configure the same positive integer `leaderLeaseMs` on all voters, strictly less than half the minimum election timeout. Call `await node.read(() => counter.value, {mode: "lease"})`. The initial read performs a fresh quorum check. Only explicit matching lease promises from a voting majority allow reuse. Peers without support can confirm a normal barrier. A lease is invalidated on leadership or membership changes, and an unapplied commit requires another barrier.

The leader counts from probe start using monotonic time. Promising voters refuse votes and local campaigns for twice the requested interval, including a full quiet period after restart. An explicit transfer waits out the window. This may delay failover. Never reduce or disable the guard on a restarted voter until every old lease has expired. Use a coordinated shutdown for configuration changes.

**Clock assumptions.** The fastest monotonic clock must advance at less than twice the rate of the slowest across all hosts, including pauses. Avoid VM suspension, clock resets or environments where that bound is unknown. Use default ReadIndex when these assumptions cannot be met. No clock-drift or physical crash campaign has been run.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts test/integration/playground-regressions.spec.ts -t "lease promise|leader lease"`. The tests verify configured duration bounds, refusal of votes across a restart, successful voting after expiry, reuse on three voters and a fresh probe after the deadline.

## Multi-Raft

Create one manager per physical node, using a distinct base data directory per node. Use the same base cluster ID and group name on all replicas for a given group. Supply a separate state machine to each group.

```ts
const manager = new MultiRaft<number>(config)
const inventory = manager.createGroup("inventory", inventoryCounter, ["a", "b", "c"])
const orders = manager.createGroup("orders", orderCounter, ["a", "b", "c"])
await Promise.all([inventory.start(), orders.start()])
// Route to the elected leader of each group independently.
await manager.close()
```

The manager derives unique cluster IDs, key prefixes and directories from the base cluster and group names. Groups share a non-blocking Redis connection. Blocking listeners and response pools are per group. Stopping a node leaves sibling groups running. Close stops all groups and releases shared resources. Create a new manager to reopen the same groups after closing. Transactions and membership changes do not span groups.

Run `bun run --cwd packages/raft test run test/integration/multi-raft.spec.ts`. The test exercises independent leaders with the same node ID, duplicate rejection, a path-like group name, shared connection ownership, stopping one group and recovering both through distinct histories.
