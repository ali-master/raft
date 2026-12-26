# Phase 4 — Versioned key-value operations

## Multi-version storage

KV revisions start at zero. Each applied SET or DELETE advances the local KV revision, including a deletion of a missing key. Raft configuration changes and no-ops do not advance it. The state machine keeps ordered versions per key with encrypted values or deletion markers. Redis holds the latest materialized hash. Replay of a consistent snapshot and its subsequent Raft commands reconstructs history. Redis alone is insufficient to reconstruct past revisions. This implementation keeps the entire retained history in memory and in snapshots. Budget for growth before enabling a sustained write workload.

Snapshot format 2 includes live fields, version chains and the revision. The machine verifies that current Redis data agrees with history before export and validates the incoming chains before replacing the hash. Version 1 snapshots load as a revision-zero baseline. Old binaries cannot read version 2. Upgrade the whole group with writes stopped and matching backups. Replicas starting with different legacy checkpoint boundaries must use a common baseline before treating revision numbers as interchangeable.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts` with Docker. It checks encrypted history, deletion and recreation, divergent data, corrupted metadata and legacy snapshots.
