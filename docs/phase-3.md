# Phase 3 — NestJS coordination

## Start here

Build the core before the NestJS package. Use the [module setup](../packages/nest/README.md#module-configuration) and TypeScript decorator settings from the package guide. Register a single default node per Nest application. This example assumes a new group and writable per-node storage.

```ts
import { Inject, Injectable, Module } from "@nestjs/common";
import {
  CoordinationStateMachine, DistributedLock, RaftCoordination, RaftModule,
} from "@usex/raft-nestjs";

@Injectable()
class Jobs {
  constructor(@Inject(RaftCoordination) private readonly raft: RaftCoordination) {}

  @DistributedLock("daily-import", { ttl: 30_000 })
  async allocate() {
    return {
      fence: this.raft.currentFence("daily-import"),
      id: await this.raft.nextId(),
    };
  }
}

@Module({
  imports: [RaftModule.forRoot({
    nodeId: "jobs-1",
    clusterId: "jobs",
    stateMachine: new CoordinationStateMachine(),
  })],
  providers: [Jobs],
})
export class JobsModule {}
```

Route calls to the current leader. Store a fence with the protected write during the locked method when the operation touches an external system. A returned token is not proof of current ownership. Shut down the Nest application to release resources.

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

## Testing utilities

Create an isolated fixture with `const group = await createRaftTestCluster(id => new MyStateMachine(id), 3)`. The helper starts real nodes, elects node zero and confirms a ReadIndex before returning. Use `Test.createTestingModule({ providers: [group.provider(0), MyService] })` for direct injection. The provider supplies the default node token only. Each machine must be independent.

Exercise partitions with `group.isolate(0)`, restore the network with `group.heal()` and inspect `group.nodes`. Close the testing module and `await group.close()` in a finally block. The test transport passes JS objects in process, storage is volatile and the fixture removes its temporary directory. Election timers still use real time. Use integration tests for serialization, disk failures and multi-process behavior.

Run `bun run --cwd packages/nest test run test/test-cluster.spec.ts` to check injection, quorum failure, healing, replication and cleanup.

## Replicated command builders

Use `@Replicated() async increment(by: number) { return { op: "increment", by }; }` on a pure async method. The wrapper requires a running local leader before calling the builder, rejects a missing command or term change and returns the command after `appendLog` succeeds. The configured state machine validates and applies that JSON-compatible command on each replica. Keep mutation and I/O out of the builder. A timeout can leave the outcome unknown. Include an application request ID and deduplicate retries.

Run `bun run --cwd packages/nest test run test/execution.spec.ts` for follower rejection and one application on each of three nodes.

## Atomic transactions

Use `@RaftTransaction() async transfer() { return [debit, credit]; }` with a state machine that treats an entire array as one atomic command. The decorator rejects empty batches and appends exactly one entry. A compatible implementation is `new AtomicStateMachine(initial, (draft, command) => { /* mutate draft */ return true; }, validateCommand)`. Supply an independent instance on each replica.

The synchronous reducer returns false for a business rejection. The whole draft is then discarded and the committed entry becomes a deterministic no-op. The method returns the committed batch in either case. If callers need the business outcome, keep request IDs and outcomes in a custom machine. Optional stateless validation can throw before append. Reducers must be deterministic and total on valid inputs. Use only JSON-safe data and no external side effects. Views are defensive copies. Snapshots contain the JSON state. This helper copies the full state per batch and does not coordinate transactions across groups.

Run `bun run --cwd packages/nest test run test/transaction.spec.ts` for preflight rejection, rollback, one index per batch, replica convergence and recovery.

## Distributed counters

Configure `stateMachine: new CoordinationStateMachine()` in `RaftModule.forRoot` or its async factory on every node. To keep ordinary commands, pass a fresh application machine to the constructor. The wrapper reserves the top-level `__raftCoordination` field. Reject that field on untrusted application input. Use a fresh cluster or explicitly migrate snapshots before adopting the wrapper. Its JSON checkpoint includes both the coordination data and the wrapped application snapshot. Roll out identical operation handlers on all replicas before using new commands.

Inject `RaftCoordination` and call `await service.increment("orders", 2)` on the leader. Each caller gets its own applied result. The default step is one. Negative safe integers decrement. Invalid input fails before append and overflow leaves the counter unchanged. Use `await service.counter("orders")` for a quorum-confirmed read. A missing counter starts at zero. Route requests to the leader. A timeout may leave a committed increment and blind retries can double count.

Run `bun run --cwd packages/nest test run test/coordination.spec.ts test/raft.module.spec.ts` for concurrent results, overflow, three replicas, wrapped application recovery and module wiring.

## Distributed ID generation

Call `await service.nextId()` on the leader for a positive safe integer. Each committed allocation advances a cluster-wide sequence independent of mutable counters. The sequence survives snapshots and leader transfer. An exhausted sequence rejects without wrapping. Timed-out requests can leave gaps. Different clusters or restoring an older checkpoint can reuse numbers. If IDs outlive a cluster history, combine them with a unique external generation identifier.

Run `bun run --cwd packages/nest test run test/coordination.spec.ts -t "unique IDs"` to check simultaneous allocations, checkpoint round trips and a live leader handover.

## Distributed semaphore

Acquire one of two slots with `const permit = await service.acquire("render", 2, 30000)`. A null result means no usable permit. On success use `permit.token` and `permit.expiresAt` and call `await service.release("render", permit.token)` in a finally block. Duplicate and stale releases return false. Capacity cannot change while any live slot remains. Tokens share the global ID sequence.

TTL is in milliseconds. The leader records time in the log. Expired slots are reclaimed on the next acquisition for that name. Keep clocks synchronized, bound the key space and stop work before expiry. A paused process can keep running after expiry. Protect external resources independently. Do not expose coordination commands to untrusted clients.

Run `bun run --cwd packages/nest test run test/coordination.spec.ts -t "semaphore|permits"` to verify transfer, checkpointing, expiry and stale release.

## Distributed locks

Use `@DistributedLock("settlement", { ttl: 30000 })` on an async method of a Nest provider. The module must expose the default node and `RaftCoordination` backed by the coordination machine. For explicit control call `await service.withLock("settlement", 30000, work)`. Contention throws `ConflictException`. Each lock uses a one-slot semaphore named `lock:<name>`. Reserve this prefix. The wrapper attempts release on both success and failure and preserves a thrown work error. If work succeeds but release fails, the call can reject after effects occurred.

Inside the method, obtain `service.currentFence("settlement")`. Pass it to the external resource, which must atomically reject older fencing tokens. Use idempotency keys for retries. The TTL is fixed and is never renewed automatically. Work must finish within that budget. Avoid detached tasks and do not assume the expiry will forcibly stop an outstanding call.

Run `bun run --cwd packages/nest test run test/coordination.spec.ts -t "decorated work"`. The in-process suites skip Redis provisioning. Integration suites retain the Redis fixture.

## Distributed scheduling

On the leader call `await service.runScheduled("reconcile", scheduledUnixMs, work)`. Use a stable job name and a positive, strictly increasing timestamp agreed across all schedulers. A committed claim advances the last slot for this name. A duplicate or earlier slot returns false. The leader verifies quorum after claiming and calls the local callback only while still in the same term. A completed callback returns true. A thrown error propagates and leaves the slot claimed.

A crash between claim and execution can skip work. Distinct slots may overlap. Retain the job name across restarts, protect external effects with idempotency keys and add a lock when overlap would be unsafe. Use a durable application queue if missed work must be retried.

Run `bun run --cwd packages/nest test run test/coordination.spec.ts -t "scheduled slots"` for racing claims, term change, failure and checkpoint persistence.

## Distributed cron

Register the same singleton provider on every replica with `CoordinationStateMachine` enabled. The module discovers decorated methods during application bootstrap and closes timers at destruction. Provide a stable, cluster-wide name. The default derives from the class and method names. Duplicate local names reject startup. Use identical schedules, time zones and synchronized clocks across replicas.

```ts
@DistributedCron("0 */5 * * * *", { name: "reconcile", timeZone: "UTC" })
@DistributedLock("reconcile", { ttl: 30_000 })
async reconcile() {
  await this.worker.process(this.coordination.currentFence("reconcile"));
}
```

The scheduler uses the cron library and defaults to UTC. The local leader claims the scheduled timestamp through Raft before invocation. Overlapping ticks on the same instance are skipped. The lock protects against overlap between instances while it remains live. An unsuccessful, missed or interrupted slot is not automatically retried. See the scheduling and fencing restrictions above.

Run `bun run --cwd packages/nest test run test/coordination.spec.ts -t "cron"` for real timers on leader and follower, lock composition, duplicate names and shutdown.

## Distributed rate limiting

On the leader use `const { allowed, remaining } = await service.consume("api:tenant42", 100, 60000, 2)`. This charges two of 100 units over a fixed 60000 ms window starting at the first successful charge. Units default to one. All numeric inputs must be positive safe integers. A conflicting policy, an earlier timestamp or a request exceeding the budget is denied without consuming units. Denials report zero available units. Use the same policy for each key across the cluster.

Each attempt is a replicated command. A timeout may already have consumed quota. Leaders supply timestamps, so synchronize clocks. Use bounded key sets because each name retains its last window across restarts. Fixed windows allow bursts across a boundary.

Run `bun run --cwd packages/nest test run test/coordination.spec.ts -t "fixed window"` for racing charges, snapshots, leader transfer and expiry.

## Nest cache adapter

Install Keyv and your Nest cache integration in the consuming app. Inject `RaftCoordination` into the async CacheModule factory. Ensure the module that exports the coordination service is visible to that factory.

```ts
CacheModule.registerAsync({
  inject: [RaftCoordination],
  useFactory: (raft: RaftCoordination) => ({
    stores: [new Keyv({
      store: raft.cacheStore(),
      namespace: "products",
      throwOnErrors: true,
    })],
  }),
});
```

Use a new store instance per namespace and Keyv's default string serializer. The store supports get, set, delete and namespace clear. Writes commit through Raft and reads require a leader ReadIndex. Direct calls on followers fail. Route cache traffic accordingly. A TTL of zero disables expiration. Expiry is logical on read. Expired records remain in storage until overwritten, deleted or cleared. Keep keys bounded and avoid storing large or sensitive objects. This store has no automatic eviction.

Run `bun run --cwd packages/nest test run test/coordination.spec.ts -t "Keyv"`. The compiled package also passed a Node smoke test with Keyv 5.6.0 and cache-manager 7.2.12 using set, get and del.


## Phase verification

Run the [workspace checks](phase-2.md#phase-verification) with Docker available. The phase checkpoint passed 283 core tests, 82 NestJS tests, 31 NestJS playground tests, 38 KV tests and 22 Observatory tests. The NestJS test fixtures include real Raft nodes with in-process transport and separate Redis-backed integration tests. They do not establish clock synchronization, downstream enforcement of fencing tokens, cross-region timing or exactly-once execution of external jobs.
