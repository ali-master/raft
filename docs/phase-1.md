# Phase 1 — Core consensus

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
