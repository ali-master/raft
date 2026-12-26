# Phase 4 — Versioned key-value operations

## Multi-version storage

KV revisions start at zero. Each applied SET or DELETE advances the local KV revision, including a deletion of a missing key. Raft configuration changes and no-ops do not advance it. The state machine keeps ordered versions per key with encrypted values or deletion markers. Redis holds the latest materialized hash. Replay of a consistent snapshot and its subsequent Raft commands reconstructs history. Redis alone is insufficient to reconstruct past revisions. This implementation keeps the entire retained history in memory and in snapshots. Budget for growth before enabling a sustained write workload.

Snapshot format 2 includes live fields, version chains and the revision. The machine verifies that current Redis data agrees with history before export and validates the incoming chains before replacing the hash. Version 1 snapshots load as a revision-zero baseline. Old binaries cannot read version 2. Upgrade the whole group with writes stopped and matching backups. Replicas starting with different legacy checkpoint boundaries must use a common baseline before treating revision numbers as interchangeable.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts` with Docker. It checks encrypted history, deletion and recreation, divergent data, corrupted metadata and legacy snapshots.

## Revision history

Use `GET /kv/{key}/history` for the serving node's local KV revision and ordered changes to a key. For example, `{"revision":7,"versions":[{"revision":2,"deleted":false},{"revision":6,"deleted":true}]}` means the key was last removed at revision six. A never-written key has an empty list. No value contents are returned. The local view may lag the leader. URL-encode the key and regenerate the SDK from the updated OpenAPI document.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts` to validate HTTP history and compile the generated SDK.

## Historical reads

Use `GET /kv/{key}/at/{revision}` to read the last value applied at or before a KV revision. The response includes the requested `revision`, the matching change's `modified` revision and the decrypted `value`. A null modified revision indicates no retained change. A non-null modified revision with a null value indicates deletion. Empty strings remain distinct. Access to this endpoint includes old values after deletion.

The API returns HTTP 400 for invalid revisions and HTTP 409 for a revision beyond the local applied view. Retry on an up-to-date replica. Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts` to verify the historical HTTP and SDK contract.

## Atomic transactions

POST `/kv/actions/transaction` to the leader with a JSON body like the following.

```json
{"changes":[{"type":"SET","key":"a","value":"hello"},{"type":"DELETE","key":"b"}]}
```

A batch contains 1 to 256 distinct nonempty keys. SET requires a string, including an empty string. DELETE omits the value. Invalid batches return HTTP 400 before proposal. The server encrypts values before appending one Raft command, issues Redis MULTI/EXEC against the node's application hash and assigns one shared revision. A successful response includes `applied: true` and the revision. Each request tracks its own result. A timeout does not guarantee failure.

Keep the Redis hash exclusive to this application. Redis execution errors are surfaced and require reconciliation before continuing. MULTI/EXEC prevents interleaved access but does not roll back arbitrary Redis runtime errors. Ordinary per-key CQRS notifications are separate from transactional updates.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts` to verify malformed inputs, atomic visibility by revision, empty strings, deletes and SDK generation.

## Compare and swap

POST `/kv/{key}/cas` with `{"expected":12,"value":"new"}` to replace a key whose latest change has revision 12. A numeric expectation checks that key's modification revision, including a deletion marker. A string compares the current plaintext value. Null matches a missing or deleted key. A missing field, negative number or invalid type returns HTTP 400. Expected and replacement strings are encrypted before replication.

The state machine evaluates the condition at apply time. Both outcomes return HTTP 201 with `{ applied, revision }`. A mismatch consumes a Raft log position but leaves the KV revision unchanged. For example, after a failed comparison, fetch history again before deciding whether to retry.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts` to check two concurrent writers, value and absence checks and invalid inputs.

## Prefix queries

Use `GET /kv?prefix=orders%3A` for current keys beginning with `orders:`. Prefixes are literal, case-sensitive strings including Unicode and punctuation. Results with a prefix use JavaScript string ordering. Omitting the parameter preserves the existing unfiltered endpoint. The implementation filters the local Redis hash in memory. Cost scales with the total number of live keys.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts` to check literal metacharacters, Unicode, deletion, missing prefixes and unfiltered listing.

## Batch operations

POST `/kv/actions/batch` with `{"keys":["a","missing","a"],"changes":[{"type":"SET","key":"a","value":"hello"}]}`. The server validates 1 to 256 nonempty read keys before proposing any changes. Optional writes follow the transaction rules. For write-only requests use the transaction endpoint. A read-only batch uses the current local revision and creates no log entry.

The response has one revision and an ordered array of items with key, modified revision and value. Missing values are null and repeated read keys retain their positions. A mixed request reads at the applied write revision even if later operations already changed the key.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts` to verify validation before writes, ordering, duplicates, missing keys and revision consistency.

## Watch API

Open `GET /kv/events/watch?key=orders%3A1` or `GET /kv/events/watch?prefix=orders%3A` using EventSource. Specify one selector. An empty prefix watches all keys. For a terminal smoke test run `curl -N 'http://127.0.0.1:3000/kv/events/watch?prefix=orders%3A'`.

The initial `ready` event contains the local revision. A `change` event includes a revision and a filtered array of key and deleted fields for one applied mutation or transaction. No values are included. Use a historical read for a value at the event revision. A `reset` indicates snapshot installation. Refresh your view on reset and reconnect. Event IDs are KV revisions. This live stream does not replay missed events or honor Last-Event-ID. Subscribe before loading your initial view and reconcile changes newer than that view. Close idle clients and disable proxy response buffering.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts` for a live Fastify stream, transactional filtering, exact-key subscription and cancellation.

## TTL and expiration

Write `POST /kv/session` with `{"value":"active","ttlMs":30000}`. The optional TTL is a positive integer in milliseconds. A new write without TTL removes the old deadline. The leader records an absolute deadline and scans for up to 64 due keys per pass every 500 ms. Each delete checks the original modification revision during apply, so a delayed cleanup cannot remove a replacement value. Snapshots retain deadlines and historical values.

A key remains visible until its expiration command commits. Clock skew, elections, loss of quorum and a backlog can delay expiration. Do not rely on this mechanism alone for access revocation or secure erasure. Watchers receive a normal deletion event.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts` to check invalid deadlines, automatic deletion, historical reads, stale comparisons and deadline restoration.

## Key leases

POST `/kv/leases/grant` with `{"ttlMs":30000,"changes":[{"type":"SET","key":"worker:1","value":"ready"}]}`. Supply 1 to 256 distinct SET operations. The returned ID identifies the group. The response includes the absolute expiry in Unix milliseconds. POST `/kv/leases/{id}/renew` with `{"ttlMs":60000}` to replace the deadline relative to leader time. DELETE `/kv/leases/{id}` to revoke. An unknown or detached lease returns `applied: false`.

A normal overwrite detaches that key. Renewal rewrites remaining versions at one new revision and emits watch changes. Revocation and expiry delete remaining members at one revision. A stale expiry checks the group's deadline before deleting. As with TTL, deadline enforcement takes effect when the cleanup command commits. Renew before the deadline. The ID is a lookup handle, not an authorization credential.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts` for grouped expiry, stale cleanup, renewal, overwrite and revocation.

## Namespaces

Use `/namespaces/{namespace}/keys` to list names and append `/{key}` to read, write or delete an item. POST accepts `{"value":"text"}`. GET returns a JSON object with a nullable value. The namespace consists of 1 to 80 ASCII letters, digits, hyphens or underscores. Writes use the same Raft transaction and encrypted version history as public keys. Lists and reads use the local view.

Before upgrading, check for legacy keys starting with a NUL character followed by `raft:`. This prefix is now reserved for internal collections. Move conflicting user keys before rollout. Public KV operations reject reserved keys and hide them from list and watch results. The global revision may still advance. Namespaces provide logical separation. Restrict HTTP access separately when data is private.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts` for conflicting names, deletion, invalid namespaces, public history, watch and batch isolation.

## Multi-tenancy

Use the namespace routes under `/tenants/{namespace}/keys` for tenant-specific access. Configure the same `KV_TENANT_ACCESS` JSON array on every server through secret management. Each entry has a nonempty `subject`, a `tenant` matching the path namespace, a `role` of `reader` or `writer`, and a distinct random bearer `token` of 32 to 512 non-whitespace characters. Restart after changing grants. Invalid or duplicate entries reject startup. Without grants all tenant requests are denied.

Send `Authorization: Bearer <token>` over a protected connection. A writer can read, write and delete within its tenant. A reader can list and read. Unknown credentials return 401 and the wrong tenant or role returns 403. Tenant data is separated from public namespaces with the same name. The guard applies only to tenant routes. Keep administrative RPC, storage and other internal interfaces inaccessible to tenants. Shared infrastructure and revision counters remain visible to operators.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts` for access failures, same-key isolation and successful authenticated requests.

## Tenant quotas

Set `KV_TENANT_QUOTAS` to a JSON array such as `[{"tenant":"north","maxKeys":100,"maxBytes":65536}]` on every server. Each limit is a nonnegative safe integer. Each tenant can appear once. Unlisted tenants have no configured limit. Restart with consistent policies across leaders.

Each tenant write records the policy with the command. Replicas evaluate the projected live key count and the combined UTF-8 byte length of tenant-local keys and plaintext values at apply time. A replacement excludes the old value. An over-limit write returns 409 and does not change KV state. Deletions remain available. History, ciphertext, log and snapshot overhead are outside this logical quota. The current implementation scans retained keys and decrypts the tenant's live values for each checked write. Size deployments accordingly.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts` to verify concurrent admission, Unicode byte counts, overwrites and capacity recovery.

## Redis protocol compatibility

Set `KV_RESP_PORT=6390` on a development leader for an optional plaintext listener on 127.0.0.1. The default is disabled. Port zero requests an ephemeral port. The listener has no authentication and exposes only the public key space. Only enable it on a trusted host. Do not forward the port to other clients.

Use `new Redis({ host: "127.0.0.1", port: 6390, protocol: 2 })` with ioredis. Supported commands are PING, GET, SET with optional EX or PX, MGET, MSET, DEL and QUIT. Connection setup supports SELECT 0, minimal INFO and CLIENT SETINFO. HELLO returns NOPROTO for fallback. Unsupported commands return an error. Strings must be UTF-8. Requests are RESP arrays of bulk strings capped at 1 MiB and 513 elements. Batch operations use at most 256 keys. MSET requires distinct keys. The listener permits 64 simultaneous sockets and closes idle clients after 30 seconds.

Requests on a connection run in order. SET and MSET write through Raft. GET and MGET serve local data. Use the actual Redis server for features outside this subset. Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts -t "RESP2"` for real ioredis negotiation and pipelining, malformed frames, Unicode and deletion counts.

## Service registry

POST `/registry/{service}` with `{"instance":"api-1","url":"https://api.internal","ttlMs":30000}`. The server validates HTTP or HTTPS addresses without connecting to them. Service and instance IDs use the namespace character rules. GET the same path for a sorted local list of instance and URL pairs. A valid lease means the registration is retained. It does not prove network reachability.

Use the returned lease ID with the standard renew and revoke endpoints. Registering the same instance detaches the old lease. Missed renewals trigger committed removal through the TTL sweep. Only allow trusted writers to register destinations and check destinations at the consumer before use. Registry routes are separate from tenant routes and have no tenant authentication.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts` to check URL validation, replacement, stale lease revocation and automatic expiry.

## Dynamic service configuration

POST `/configuration/{service}` with `{"settings":{"locale":"fa","workers":4}}` to replace the entire settings document through the leader. GET the same route for the current local settings, or null if unpublished. Service IDs follow namespace naming rules. Settings are JSON objects limited to 65536 UTF-8 bytes after serialization. The storage layer encrypts documents and separates them from public keys.

These administrative routes do not inherit tenant authorization. Restrict them to trusted operators and services. Avoid storing secrets in configuration, since previous values remain in history. Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts -t "configuration|compiles the SDK"` for document validation, reads, writes and client generation.

### Environment isolation

Add `?environment=stage` or `?environment=prod` to configuration requests. The default is `default`. Environment identifiers are case-sensitive and allow 1 to 80 ASCII letters, digits, underscores or hyphens. Identical service names in different environments have independent values. The boundaries are logical. Use access controls around the HTTP service to restrict each environment.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts -t "configuration|compiles the SDK"` to verify these routes and the generated client.

### Configuration versioning

GET `/configuration/{service}/versions?environment=prod` for the chronological list of retained revisions. Insert `/{revision}` after `versions` for the exact document. A revision that belongs to another environment, service or key returns 404. The ordinary GET returns the last modification revision alongside the settings. Missing documents return null fields. A replica can lag the leader.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts -t "configuration|compiles the SDK"` to verify these routes and the generated client.

### Configuration rollback

POST `/configuration/{service}/rollback/{revision}?environment=prod` on the leader. The selected settings must belong to this service and environment. The server republishes the document and returns its new revision. Both the original and the intervening versions stay available. This operation replaces the current document. Coordinate concurrent administrative writes.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts -t "configuration|compiles the SDK"` to verify these routes and the generated client.

### Feature flags

Publish `{"settings":{"flags":{"newCheckout":true}}}`. Flag names use the same character rules as environment names. Values must be literal JSON booleans. GET `/configuration/{service}/flags/newCheckout?environment=prod` for `enabled` and the document revision. A missing flag or document evaluates to false. This endpoint reads the local committed view and does not implement percentage rollouts.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts -t "configuration|compiles the SDK"` to verify these routes and the generated client.

### Configuration validation

Supply `KV_CONFIG_SCHEMAS` as a JSON array in trusted server configuration. For example, `[{"service":"api","environment":"prod","schema":{"type":"object","properties":{"workers":{"type":"integer","minimum":1}},"required":["workers"],"additionalProperties":false}}]`. The server compiles each schema at startup with Ajv in strict mode. Use synchronous, self-contained schemas. Duplicate definitions reject startup. Apply identical configuration on all servers.

Publishing and rollback both check the selected schema before proposing a command. Invalid documents return 400 without advancing the log. Unlisted pairs retain the base document and flag checks. Changing the schema does not rewrite existing documents.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts -t "configuration|compiles the SDK"` to verify these routes and the generated client.

### Live configuration watch

Listen for named `configuration` events from `GET /configuration/{service}/watch?environment=prod` via SSE. The first event contains the local settings and modification revision or two nulls for an unpublished document. Each update or snapshot installation sends the current view again. Reconnecting clients receive the latest local document. The stream may omit intermediate versions across disconnections.

Protect the endpoint like configuration reads since it sends entire settings. Reconnecting to an older replica can yield a stale revision. Use the version list to audit missed changes.

Run `bun run --cwd packages/kv-server test run test/integration/data-contract.spec.ts -t "configuration|compiles the SDK"` to verify these routes and the generated client.

### SDK hot reload

The [SDK example](../packages/kv-server-sdk/README.md#live-configuration) uses `watchConfiguration` with a synchronous application validator. It keeps the latest valid, structured-cloneable result when an older event arrives or parsing fails. Use a fresh watcher for a different cluster. Shut it down explicitly.

Run `bun run --cwd packages/kv-server-sdk build` and `bun run --cwd packages/kv-server-sdk test` to check version ordering, invalid documents, defensive copies and disposal. The client test uses an injected EventTarget. The server integration suite exercises the HTTP event stream separately.

## Phase verification

Run the [workspace checks](phase-2.md#phase-verification) and `bun run --cwd packages/kv-server-sdk test`. The phase checkpoint passed builds, type checks, lint and 479 tests across core (283), Nest (82), Nest playground (31), KV (60), Observatory (22) and SDK (1).

The tests use disposable data. Before upgrading a legacy deployment, rehearse recovery from a common checkpoint across all replicas and size memory for retained history. No production migration or mixed-version rollout was exercised.
