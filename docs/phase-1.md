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
