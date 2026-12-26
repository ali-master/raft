# Phase 3 — NestJS coordination

## Leader-only methods

Import `LeaderOnly` from `@usex/raft-nestjs` and use `@LeaderOnly() execute(delta: number) { return this.count += delta; }` on an instance method of a Nest provider or controller in a module importing `RaftModule`. Nest injects the default node through a private symbol. The wrapper preserves method metadata, arguments, receiver and return value. Calls without injection or on a stopped node, follower or candidate throw `ServiceUnavailableException` before invoking the method.

This is a local role check at entry. A partitioned leader can still believe it leads and a running method can outlive its leadership. Use a fresh quorum check and resource-side fencing for sensitive effects.

Run `bun run --cwd packages/nest test run test/execution.spec.ts` for direct provider invocation and metadata checks.

## Require quorum

Use `@RequireQuorum() async inspect() { return this.view(); }` on async methods. Every invocation waits for a new leader ReadIndex, including application through the captured commit index. A missing quorum or a term change before invocation raises `ServiceUnavailableException`. Exceptions from the method itself propagate unchanged. The check covers entry only. It does not roll back side effects or prevent subsequent leadership changes.

Run `bun run --cwd packages/nest test run test/execution.spec.ts` to exercise a partition, term change and stacked decorators.

## Leadership acquisition

Decorate a provider method with `@OnLeadershipAcquired() start(event: RaftEvent) { /* inspect event.data.term */ }`. Import the event type from `@usex/raft`. This name uses the existing local `OnLeaderElected` event. Choose one spelling per handler. The event fires at election time before the new leader has necessarily committed its first entry. Protect writes with their own preconditions. Event handlers are asynchronous notifications and their failures are logged.

Run `bun run --cwd packages/nest test run test/leadership.spec.ts` for discovery, payload forwarding and listener teardown.

## Leadership loss

Use `@OnLeadershipLost() cancel(event: RaftEvent) { this.controller.abort(); }` to cancel work associated with a former leadership term. The local node emits `LEADERSHIP_LOST` when a leader becomes a follower or is stopped. The payload includes the old `term` and `reason` (`demotion` or `stop`). Initial follower startup and subsequent follower transitions are silent. Guard against late callbacks from older terms. Handle Nest module destruction separately because listeners detach during teardown.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts -t "reports leadership loss"`, rebuild the core, then run `bun run --cwd packages/nest test run test/leadership.spec.ts`.
