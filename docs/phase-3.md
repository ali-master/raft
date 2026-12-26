# Phase 3 — NestJS coordination

## Leader-only methods

Import `LeaderOnly` from `@usex/raft-nestjs` and use `@LeaderOnly() execute(delta: number) { return this.count += delta; }` on an instance method of a Nest provider or controller in a module importing `RaftModule`. Nest injects the default node through a private symbol. The wrapper preserves method metadata, arguments, receiver and return value. Calls without injection or on a stopped node, follower or candidate throw `ServiceUnavailableException` before invoking the method.

This is a local role check at entry. A partitioned leader can still believe it leads and a running method can outlive its leadership. Use a fresh quorum check and resource-side fencing for sensitive effects.

Run `bun run --cwd packages/nest test run test/execution.spec.ts` for direct provider invocation and metadata checks.

## Require quorum

Use `@RequireQuorum() async inspect() { return this.view(); }` on async methods. Every invocation waits for a new leader ReadIndex, including application through the captured commit index. A missing quorum or a term change before invocation raises `ServiceUnavailableException`. Exceptions from the method itself propagate unchanged. The check covers entry only. It does not roll back side effects or prevent subsequent leadership changes.

Run `bun run --cwd packages/nest test run test/execution.spec.ts` to exercise a partition, term change and stacked decorators.
