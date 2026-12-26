# Phase 0 — Correctness and recovery

The [audit](raft-spec-audit.md) describes the original failures. The sections below document changes and regression checks. Run commands from the workspace root with Bun and Docker available. The integration suite uses disposable Redis instances.

## R1 — Persistent Redis keys

Raft writes term, vote, commit progress and log entries with Redis SET, without an expiration. The legacy redis.ttl option has no effect on these writes. Discovery and response keys retain their independent lifetimes.

Before upgrading, back up each node and inspect its exact state and log keys. Existing timers survive until the key is rewritten. Use Redis PERSIST on verified, still-present consensus keys before their deadlines. If any entries have expired, recover from a verified copy before rejoining the cluster. Configure Redis persistence and avoid eviction. Plan capacity for log retention until compaction.

Run `bun run --cwd packages/raft test run test/core/raft-log.spec.ts test/integration/spec-compliance.spec.ts -t "does not expire|appendEntry"`. The integration check sets a one-second TTL and verifies Redis reports -1 for both key types.
