
# Phase 6 · Production controls

## Mutual TLS for TCP

Provide a private cluster CA bundle, local certificate chain and unencrypted private key as PEM strings or buffers. Read them from an access-controlled secret mount. Set the same TLS policy on every endpoint. Certificates must allow server and client authentication and cover the configured DNS name or IP in their subject alternative names.

```ts
import { readFileSync } from "node:fs";
import { TcpTransport, jsonCodec } from "@usex/raft";

const transport = new TcpTransport(nodeId, endpoints, 16 * 1024 * 1024, jsonCodec, {
  ca: readFileSync("/run/secrets/ca.pem"),
  cert: readFileSync("/run/secrets/tls.crt"),
  key: readFileSync("/run/secrets/tls.key"),
});
```

With this option TCP requires TLS 1.2 or newer and validates both certificate chains and the destination host. There is no plaintext retry. Omitting the option preserves plaintext for existing installations. Rotate files by recreating transports. CA trust alone admits other clients from the same CA. Protect the endpoint map and restrict network access.

Run `bun run --cwd packages/raft test run test/integration/mtls.spec.ts test/integration/tcp.spec.ts` with OpenSSL on PATH. The test generates temporary certificates, accepts a trusted pair and rejects an untrusted client and a mismatched server address before invoking the receiver. The mTLS test also passed under Node using Vitest.

## Node identity

For mutually authenticated TCP, add `identities` to the TLS options on every node. This map uses the same keys as the endpoint map. Generate each value with `new X509Certificate(peerPem).fingerprint256` from `node:crypto` using trusted certificates distributed out of band. Include the local node. The constructor requires one distinct SHA-256 leaf certificate fingerprint per endpoint and checks the local certificate. Outbound calls verify the destination before sending the RPC. Inbound requests check their claimed sender against the client certificate before dispatch.

Changing leaf certificates requires coordinated map updates and new transports. Keys are never included in the mapping. Certificate checks supplement cluster membership controls. The mutual TLS tests exercise valid pins, two different clients of one CA, server substitution, certificate reuse and consistency of the candidate field on vote requests.

## HTTP roles

The KV server's `AppModule` installs a global Nest guard. Set `KV_HTTP_GRANTS` to a JSON array of records with a nonempty `subject`, a `role` below and the hex SHA-256 digest of a random bearer token in `sha256`. Use at least 32 random bytes encoded as base64url and send `Authorization: Bearer <token>` over HTTPS. Malformed or duplicate grants prevent startup. An empty array requires authentication and grants no access. Omitting all HTTP authentication settings preserves the previous public mode.

| Role | Authorized routes |
| --- | --- |
| reader | GET and HEAD for KV, namespaces, registry, service configuration and Raft status |
| writer | Reader access plus writes to KV, namespaces and registry |
| admin | Writer access plus configuration changes |
| peer | Only POST to the Raft RPC controller |

Only trusted cluster machines should receive the peer role. Separate its network path from user traffic. Unknown controllers fail closed. Health checks remain public and tenant routes retain their own required bearer grants. Swagger assets and the separate loopback RESP listener are outside the Nest guard. Restrict or disable those separately. Importing individual modules alone does not install this application policy.

Run `bun run --cwd packages/kv-server test run test/integration/access.spec.ts` for Fastify 401/403/200 cases, role separation and invalid configuration.

## API keys

Provision a dedicated protected directory, writable only by the key manager. Mount it read-only on the API server. Set `KV_API_KEY_DIR` on both processes. Each random key has a unique ID, subject, role and expiry. The server reads its digest on every authenticated request. A missing, malformed, expired or revoked record cannot authorize a request. Static grants remain independent.

```sh
export KV_API_KEY_DIR=/run/raft/http-keys
bun packages/kv-server/scripts/keys.ts issue analytics reader 86400
bun packages/kv-server/scripts/keys.ts list
bun packages/kv-server/scripts/keys.ts revoke "$KEY_ID"
```

Issue prints the secret once. Capture stdout privately and send the token in the Bearer header. Never log the result. List omits secrets and digests. Lifetime is 1–31536000 seconds. To rotate, issue a replacement, update clients and revoke the old ID. Replicate changes across all serving instances. Revoking affects subsequent requests. Disconnect existing SSE sessions separately. The access integration suite checks digest-only storage, invalid tokens, expiration, path validation and immediate revocation. An isolated CLI smoke run also exercised all three operations.

## JWT access tokens

Set `KV_OIDC` to JSON with an exact issuer, dedicated API audience and trusted JWKS endpoint.

```json
{
  "issuer": "https://id.example/realms/operations",
  "audience": "raft-api",
  "jwksUri": "https://id.example/realms/operations/protocol/openid-connect/certs"
}
```

Configure the issuer to include a server-controlled string claim `raft_role` in access tokens. Allowed values are reader, writer and admin. Reserve the API audience for access tokens. The guard checks the signature with jose, accepts RS256 and ES256, requires exp and a nonempty sub and enforces issuer and audience. Send the token as a Bearer credential. Verification failures return 401. Role restrictions still return 403. Static grants and API keys can coexist with JWT.

Use either an HTTPS JWKS URI or a local public `jwks` object containing a keys array. Configure these from trusted deployment settings. The application does not implement a browser login flow. The access suite signs ES256 tokens locally and tests mismatched keys, subject, role, issuer, expiration, audience and insecure endpoint configuration. Live identity provider integration remains unverified.

## Encryption at rest

Use a fresh data directory and storage namespace. Load 32-byte random keys from your secret manager. Give each key a stable unique ID and each node a dedicated key set.

```ts
import { AtRestKeys } from "@usex/raft";
const keys = new AtRestKeys("current", { current: keyBytes });
config.persistence.encryption = keys;
```

WAL records use AES-256-GCM after optional compression with a random 12-byte nonce per record. Mirrored log entries use the same key set with their storage key as associated data. WAL records bind to their segment ID. Keys are copied into private fields. Unencrypted records are rejected when encryption is configured. A wrong or missing key prevents recovery. Keep backed-up keys separate from storage. This configuration does not migrate existing data. Verify recovery into a clean encrypted deployment before switching.

Segment metadata, file names, hard-state adapter keys, application-owned state, RPC traffic, diagnostics and exported archives need separate protection. Never put secrets in identifiers or logs. Run `bun run --cwd packages/raft test run test/persistence/encryption.spec.ts` for configuration, wrong keys, context separation, randomized encryption and recovery with and without a WAL.

### Snapshots

The same `persistence.encryption` protects encoded snapshots, incremental manifests and blocks, incoming partial chunks and their resume checkpoints. The chunk offset counts plaintext bytes. Reopening an encrypted partial transfer reconstructs its current length by reading the saved chunks. Budget memory for the assembled snapshot. The ciphertext is local to each node. Use authenticated transport independently. Incremental block file names reveal repeated block hashes. Use full snapshots when revealing repeated blocks is unacceptable.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts -t snapshot`. The transfer test exercises plaintext and encrypted restart, checks the partial file, checkpoint, manifest and block encodings, verifies the resumed offset, then restarts again to restore the applied values.

## Automatic key rotation

Call `const stop = keys.startRotation(60000, loadCurrentKey, reportError)`. The asynchronous loader returns a durable `{ id, key }` from a secret manager. Set a provider timeout and use a nonthrowing error callback. Polling begins after the interval and waits for each load to finish before scheduling another. Call `stop()` during shutdown.

A fresh ID changes future writes. Repeating the current ID and bytes is harmless. An invalid key, provider error or historical ID reuse leaves the current key in place. Rotation does not rewrite files or reusable blocks. Load all required historical keys when constructing the key set on restart. Retain them until all dependent backups, partial transfers and snapshots expire. The encryption suite uses a fake clock to check successful rotation, failed loads, duplicate IDs, historical reads and cancellation.

## HTTP audit trail

Set `KV_AUDIT_FILE` to an absolute path in a protected directory on each KV server. Each guarded HTTP operation except health gets a random correlation ID, timestamp, method, controller and handler, access decision, and subject and role where authenticated. The later record captures completion status or disconnect. A tenant-check entry precedes the tenant-specific guard. When access enforcement is off the subject may be absent. Paths, authorization headers and payloads are omitted.

The server appends synchronous JSON lines and returns 503 before dispatch if the initial append fails. A failed completion append is logged and cannot undo the operation. Long-lived streams produce a completion record when closed. This local file is neither a transactional nor tamper-proof ledger. Protect preexisting permissions, monitor disk use, rotate externally and ship to restricted storage. Swagger, RESP, offline key management, node transports and rejected requests before Nest dispatch are outside this guard. Check other loggers separately. The access test covers successful and denied requests, omission of sensitive fields and unavailable storage.

## Cluster admission

Set `admittedNodes` on each Raft configuration to the full set of permitted node IDs. Include self, all current voters, incoming and outgoing joint members, and learners. Provide explicit bootstrap `peers` when using this policy. Admission alone gives no voting rights. Combine it with a transport that authenticates sender identity. Configure the same policy across the cluster before changing membership. To retire an ID, complete membership removal, checkpoint and update every replica's bootstrap settings and allowlist. Retain historical IDs while any node still needs to receive older configuration records.

The node checks configured and recovered membership, candidate and leader IDs on incoming RPCs, snapshot membership and proposed configuration changes. Unknown senders are rejected before updating a term. Leaving the option unset preserves existing discovery. Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts test/membership.spec.ts` to cover all RPC families, denied voter and learner additions and unchanged state after rejection.

### KV bootstrap

Set `RAFT_VOTERS=db-0,db-1,db-2` identically on all replicas with a unique matching `RAFT_NODE_ID`. This sets the bootstrap voter list and a fixed admission allowlist. It requires unique nonempty IDs and local membership. Omit the variable to retain discovery. Changing environment variables is not a membership migration. Use the core membership workflow to change voters. Run `bun run --cwd packages/kv-server test run test/unit/redis-config.spec.ts` for identity validation.

### Readiness

Use `/health/liveness` for process checks and `/health/readiness` for Raft and storage. A running leader or a follower with a recognized current-term leader can pass the Raft check. A candidate or a stopped node cannot. Readiness does not certify fresh quorum contact or identify a write target. Send writes to the leader. The KV health indicator test covers both boolean and structured results, followers with and without a leader, candidates and leaders.

## Kubernetes operator

Build the KV Server with `docker build -f packages/kv-server/Dockerfile -t raft-kv:local .` from the workspace. In `ops/operator` run `bun install --frozen-lockfile`, `node --test check.mjs` and `docker build -t raft-operator:local .`. Load both images into a disposable Kind cluster or substitute trusted registry digests in both manifests. Use a dedicated namespace with trusted administrators only. Permission to set the image effectively grants access to the workload secret and volumes. Restrict access to Redis and HTTP with network policies.

1. Provide private Redis at `redis:6379`, a default storage class and a Secret named `orders-credentials` containing the stable `ENCRYPTION_KEY`, `KV_HTTP_GRANTS` JSON and optional `REDIS_PASSWORD`. An empty grants array locks out application requests while probes remain available.
2. Run `kubectl apply -f chart/crds/crd.yaml`, wait for the CRD to become Established, then `kubectl apply -f chart/operator.yaml -f example.yaml`. The namespaced controller polls every ten seconds. For a single local pass use `KUBECONFIG=/path/to/config RAFT_NAMESPACE=default node controller.mjs --once` instead of deploying it.
3. Check `kubectl rollout status statefulset/orders --timeout=3m`, `kubectl get pvc` and `kubectl logs deployment/raft-operator`. Repeat reconciliation. Verify that changing replicas to 5 with a server dry run fails. Service links are disabled because Kubernetes would inject a URL into REDIS_PORT.
4. Deleting the custom resource removes owned services and workloads. PVCs and Redis data survive. Never reuse names across independent histories. Back up before removal.

Each cluster owns a headless Service and parallel-start StatefulSet with one 1 GiB volume per voter. Names must start with a letter and use up to 50 lowercase DNS label characters. Choose 3, 5 or 7 voters at creation. Reconciliation refuses foreign owners or changed membership. Secret content changes require a controlled restart. Keep one controller per namespace.

## Helm installation

Run `sh ops/operator/check-chart.sh` for render checks. With the same prerequisites and Secret as above, use `helm upgrade --install orders ops/operator/chart --set image=raft-kv:local,operator.image=raft-operator:local,redisHost=redis,secretName=orders-credentials,replicas=3`. Replace local images for a registry deployment. For subsequent releases in that namespace use distinct names and credentials and set `operator.enabled=false`. Keep the release owning the controller installed while other clusters need it.

Helm creating the custom resource precedes readiness. Wait for the StatefulSet to exist and then run `kubectl rollout status statefulset/orders`. Helm retains CRDs on uninstall and skips CRD upgrades. Apply the reviewed schema in `chart/crds` before updating the controller. Removing a release removes its workload but leaves data as described above.

## Rolling upgrades

Back up, check all voters are ready and verify protocol and data format compatibility first. The StatefulSet uses RollingUpdate, one ordinal at a time, with a ten-second availability window. KV enables Nest shutdown hooks for SIGTERM. Avoid concurrent node drains.

For three voters, run `helm upgrade orders ops/operator/chart --reuse-values --set image=raft-kv:v2,partition=2`. Wait until the controller copies the image and partition to the StatefulSet. Run `kubectl rollout status sts/orders` and check that only orders-2 changed. Verify reads and replication, then repeat with partition 1 and finally 0. For a full automatic rollout use the default 0. A partition equal to the replica count pauses replacements. The chart and CRD use the same ordinal boundary.

If a canary fails, revert the release and confirm the old template has been reconciled. Kubernetes may require deleting the failed pod after rollback. Verify a healthy majority first and retain its PVC. Never roll back an incompatible storage migration. Test with `node --test ops/operator/check.mjs` and two image tags on a disposable cluster.

## Protocol negotiation

Leave `protocolVersions` unset for the existing v1 RPC envelope. Set `protocolVersions: [1, 2]` on both senders and receivers during a rolling upgrade. Each request advertises supported versions. The receiver chooses the highest common version before dispatch. V2 echoes an independent random RPC ID and version in each response. The sender rejects mismatches. Missing version fields mean v1. The log format, transport codecs and snapshot formats still need independent compatibility checks.

Only require `[2]` once all members support v2. A legacy binary can process an incoming request before its v1 reply is rejected. Version negotiation does not authenticate peers. Keep authenticated transport enabled. Run `bun run --cwd packages/raft test run test/integration/transport.spec.ts` to exercise a mixed cluster, incompatible requests before term changes and mismatched acknowledgments.

## S3-compatible backups

Install `@aws-sdk/client-s3` in the calling application. Pass an AWS SDK v3 aggregate client in Node or Bun with a private bucket, TLS and credentials restricted to the backup prefix. Use a separate persisted 32-byte key from your secrets manager. Keep historical keys until the corresponding objects expire.

```ts
import { S3 } from "@aws-sdk/client-s3";
import { AtRestKeys, S3Backup } from "@usex/raft";

const store = new S3Backup(new S3({ region }), new AtRestKeys("k1", { k1: backupKey }));
const key = "orders/" + crypto.randomUUID();
const receipt = await store.upload(node, bucket, key);
const bytes = await store.download(bucket, key, receipt.clusterId);
```

Record the receipt and exact key outside the cluster. The provider must honor conditional PutObject with If-None-Match * to prevent replacement. Enable bucket versioning or object lock for stronger retention. AES-GCM binds the cluster ID and object key. Loading also verifies archive integrity. Each object is buffered in memory and capped at 128 MiB after encryption. Use `sh ops/test-minio.sh` for a disposable MinIO round trip, overwrite rejection and integrity tests. No credentials or keys go in the archive.

## Automated disaster recovery

After fencing failed writers, use the trusted receipt for the exact recovery point. Supply ordered, time-bounded loaders from separate backup locations. Each candidate must cover the requested index. Create a fresh isolated state machine for each replay, disable external side effects and validate business invariants or compare a deterministic digest against an independently recorded value.

```ts
const restored = await recoverDisaster({
  clusterId: receipt.clusterId,
  index: receipt.appliedIndex,
  sources: [primary, secondary].map(store =>
    () => store.download(bucket, key, receipt.clusterId)),
  create: createEmptyMachine,
  verify: checkApplicationState,
  discard: closeAndRemoveStaging,
});
```

Replay or validation failure discards that staging instance and tries the next source. Allocation or cleanup failure stops recovery. If no candidate succeeds inspect AggregateError.errors. The result contains the verified machine and zero-based source index. The caller owns the successful instance. This restores application state only. Provision fresh Raft membership separately, verify quorum and switch traffic after validation. Never inject a recovered machine into a live log or start a second writable cluster under the original identity.

Run `bun run --cwd packages/raft test run test/integration/recovery.spec.ts test/integration/spec-compliance.spec.ts` to test fallback, failure isolation and point-in-time replay.

## Phase verification

Run the [workspace checks](phase-2.md#phase-verification), SDK tests, Docker command tests, MinIO tests and operator checks described above. For an isolated deployment drill, load tagged test images into Kind, provide disposable Redis and credentials, test the operator example and install a second release with the controller disabled. Verify that only the highest ordinal changes at partition 2, then set partition 0 and wait for all voters to become ready. Use a unique cluster name and a dedicated kubeconfig.

The local drill used two three-voter clusters, separate PVCs and two tags of the same KV build. A fresh KV image built with the frozen lockfile also passed standalone readiness against disposable Redis. These checks do not establish compatibility between different production releases, storage classes, identity providers or managed KMS services. The recovery tests never overwrite a production cluster.
