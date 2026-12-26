# Phase 2 — Storage and transport independence

## Storage contract

Assign a caller-owned `RaftStorage` to `config.storage` before constructing a node. Without it, the existing Redis client handles storage. The interface provides async `get` (null on miss), `set`, variadic `del` and `keys` with a trailing wildcard for the node log prefix. Preserve strings exactly, reject failed writes and do not expire keys. Use unique, glob-safe node IDs and key prefixes. Nodes sharing a backend require disjoint namespaces. Close caller-owned resources after stopping the node.

The storage adapter handles hard state and entries. Transport, peer discovery, the optional file WAL and application snapshots have separate lifecycles. The WAL is the primary recovery source when enabled. Switching the adapter does not migrate existing data. Stop writes and restore a matching backup before switching. With WAL disabled, startup sorts stored entries and rejects index gaps.

Run `bun run --cwd packages/raft test run test/integration/storage.spec.ts test/core/raft-log.spec.ts`. With WAL disabled the adapter test checks term persistence, log compaction, snapshot-plus-suffix restart and absence of consensus state in the transport Redis database.

## SQLite

```ts
import { Database } from "bun:sqlite"
import { SQLiteStorage } from "@usex/raft"

const db = new Database("node-a.sqlite", { create: true })
db.run("PRAGMA synchronous = FULL")
config.storage = new SQLiteStorage(db)
// Construct and run the node. Stop it before closing this database.
```

The adapter creates one table named raft_storage, binds all key/value parameters, and deletes multiple keys in one statement. Use an independent database per node and a writable persistence directory. The caller owns the database and must call `db.close()` after shutdown. The adapter does synchronous database I/O and expects SQLite JSON functions. SQLite replaces Redis persistence. A Redis transport still requires Redis.

Run `bun run --cwd packages/raft test run test/integration/storage.spec.ts -t SQLite`. This opens a real database, verifies consensus restart, closes and reopens the file, checks prefix matching with literal wildcard characters, and deletes multiple keys. Node.js consumers can import the core without loading bun:sqlite.

## LevelDB

Install `level` in the consuming app and use string keys and values. The caller owns the database. The adapter starts ordered iteration at the literal prefix, stops on the first nonmatch, requests synchronous writes and uses a single batch for deletes.

```ts
import { Level } from "level"
import { LevelStorage } from "@usex/raft"

const db = new Level<string, string>("node-a.level")
config.storage = new LevelStorage(db)
// After stopping the node, call await db.close().
```

Run `bun run --cwd packages/raft test run test/integration/storage.spec.ts -t Level`. The workspace fixture checks the driver contract and node recovery. A separate local smoke test built and type-checked the example against level 10, closed and reopened a real LevelDB database and verified Unicode values, enumeration and deletion. A RocksDB driver must provide the same string, missing-value, iteration and sync semantics before use. Native RocksDB has not been tested.

## In-memory storage

Use `config.storage = new MemoryStorage()` for disposable tests and simulations. A fresh instance starts empty. Reusing the same instance retains its contents until the process exits or the instance is discarded. For a memory-only run disable both the file WAL and automatic snapshots and use a clean, temporary data directory. Explicit snapshot creation can still write files. Do not rely on an in-memory node to remember its vote across a process restart.

Run `bun run --cwd packages/raft test run test/integration/storage.spec.ts -t MemoryStorage` to verify isolated instances, compaction, literal prefix enumeration and restoration using the same store.

## Transport contract

Set `config.transport` to a separate `RaftTransport` for each node and provide explicit voting peers. The transport implements `start(receive)`, `request(message, signal)` and `stop()`. It routes envelopes by cluster and destination ID, honors AbortSignal and releases listeners on stop. One RPC dispatch path serves Redis and custom transports. The node rejects a wrong destination, cluster or invalid term. Transport adapters are responsible for authenticating peers and validating their wire format.

The network layer enforces requestTimeout and aborts in-flight operations at shutdown. The default transport continues to discover peers through Redis. Supplying both a storage adapter and a transport bypasses Redis connections. When using the default configuration factory its Redis settings can remain at their defaults. Explicit membership determines whom to contact. Reachability is established by RPC responses.

Run `bun run --cwd packages/raft test run test/integration/transport.spec.ts test/network/raft-network.spec.ts`. Three nodes use an in-process transport and an unreachable Redis endpoint. The test verifies election, write, read, catch-up and shutdown. A stalled transport is cancelled at deadline and shutdown.

## Native TCP with SQLite

```ts
import { Database } from "bun:sqlite"
import { RaftEngine, RaftNode, SQLiteStorage, TcpTransport } from "@usex/raft"

const peers = {
  a: { host: "127.0.0.1", port: 8201 },
  b: { host: "127.0.0.1", port: 8202 },
  c: { host: "127.0.0.1", port: 8203 }
}
const id = "a"
const config = RaftEngine.createDefaultConfiguration(id, "demo")
config.peers = Object.keys(peers)
config.persistence.dataDir = "./data-" + id
const db = new Database(id + ".sqlite", { create: true })
config.storage = new SQLiteStorage(db)
config.transport = new TcpTransport(id, peers)
const node = new RaftNode(config, stateMachine)
await node.start()
// At shutdown, await node.stop() before db.close().
```

Run one instance for each ID with its own state machine and files. The transport opens one TCP connection per RPC. A four-byte big-endian size precedes a JSON frame. Snapshot buffers use base64 and log timestamps are restored to dates. Configure the third constructor parameter to change the 16 MiB frame limit. Abort cancels a call and shutdown destroys active sockets.

Use trusted, isolated test networks only. This transport is plaintext. Configured IDs are routing checks and cannot authenticate a sender. Do not expose these listeners publicly. Switching to TCP removes the Redis service requirement when a separate storage adapter is configured.

Run `bun run --cwd packages/raft test run test/integration/tcp.spec.ts`. Three real loopback listeners and three SQLite files exercise election, Unicode, offline snapshot catch-up, a multi-packet transfer, quorum reads, size limits, cancellation and shutdown. Redis clients stay unconnected. The shared Vitest fixture itself still uses Docker.

## Chunked snapshot transfer

Set `network.snapshotChunkBytes` to a positive integer on the sending node. Omit it for single-buffer compatibility. Upgrade receiving members first. Every intermediate reply must confirm the expected next byte offset. The leader checks role and term between pieces and advances replication only after the final acknowledgement. Keep the TCP frame limit above the base64-encoded chunk plus metadata. Both endpoints still need memory for a complete application snapshot.

Run `bun run --cwd packages/raft test run test/integration/tcp.spec.ts test/snapshot.spec.ts test/integration/spec-compliance.spec.ts`. The real TCP test transfers 90,008 bytes across three chunks and checks exact offsets, lengths, final markers and the restored Unicode value.

## End-to-end snapshot integrity

The leader attaches one SHA-256 digest of the snapshot boundary, voter and learner configuration, and original binary payload to every piece. The receiver binds that digest to the transfer and verifies the assembled bytes before updating application or log state. This check is separate from the on-disk RAFT1 integrity check. Legacy requests without a checksum remain compatible. A checksum detects accidental damage and does not authenticate peers.

Run `bun run --cwd packages/raft test run test/integration/tcp.spec.ts test/integration/spec-compliance.spec.ts -t "TCP|checksum|chunk"`. A bad digest must leave the application, first log index and commit index unchanged. Valid multi-piece transfers retain their exact content.

## Resuming snapshots

For checksummed transfers the follower records its byte count and identity in install.part.offset alongside install.part. On reconnect the leader sends the initial chunk again. When the saved length, leader, term, boundary, configuration and checksum match, the receiver returns the existing position. The sender skips acknowledged interior chunks. The receiver verifies the full content before installation. If the checkpoint is missing or inconsistent the next initial request starts fresh. This mechanism supersedes the phase-zero restart restriction for checksummed transfers. Legacy transfers restart at zero.

Run `bun run --cwd packages/raft test run test/integration/tcp.spec.ts test/integration/spec-compliance.spec.ts -t "snapshot transfer|TCP|chunks"`. One case restarts the receiving node after two pieces. Another drops the second acknowledgement on a real TCP connection. The observed offsets are 0, 32768, 0 and 65536.

## WAL compression

Set `persistence.walCompression: true` to enable gzip for large records when it reduces stored bytes. Each compressed line begins with gz1 and a colon. Readers handle plain and compressed records together, including after the option is disabled. The original decoded entry still goes through checksum verification. The writer leaves records over 64 MiB uncompressed to match the decompression bound. Compression consumes CPU in the serialized persistence path. Benchmark your workload before enabling it.

Back up files and upgrade readers first. Older binaries cannot read compressed records. Turning off compression does not rewrite existing segments. Run `bun run --cwd packages/raft test run test/persistence/wal-engine.spec.ts test/persistence/wal-recovery.spec.ts` to verify mixed recovery, byte reduction, corruption rejection and existing WAL behavior.

## Incremental snapshots

Set `persistence.snapshotBlockBytes` to a positive integer such as 65536. The node splits the application buffer into fixed-size blocks, reuses verified content under snapshot-blocks and writes a RAFTB1 manifest for each checkpoint. Changing just the log boundary does not change application block IDs. Snapshot creation still materializes the application buffer. The optimization reduces new disk writes for stable regions. Remote peers receive complete application bytes and choose their own disk format.

Keep the manifest and snapshot-blocks directory together when backing up. Old blocks remain on disk. Do not remove individual blocks while any retained manifest references them. Older binaries cannot read the manifest. Disabling the option affects newly written files and leaves existing snapshots readable by this version.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts -t incremental`. Two checkpoints share a block. Recovery succeeds with incremental writing disabled and fails after a block is corrupted.

## Point-in-time recovery

Call `const bytes = await node.exportArchive()` on a running node. The archive contains the latest checkpoint and the contiguous suffix through the local applied index. Inspect the inclusive bounds using `const { clusterId, baseIndex, appliedIndex } = inspectArchive(bytes)`. Check the expected cluster and choose an index within those bounds. Run `await recoverAt(bytes, freshMachine, index)` on a new isolated application state machine. Omitting the index selects the latest applied state.

Earlier history requires an older archive. The index is local to this cluster history and independent of wall clocks. Restore replays only application commands. It does not import membership, votes or terms into a live group. Dispose of the target on application error. Keep replay deterministic and disable external side effects. Budget RAM for the entire archive and base64 snapshot. Checksums detect corruption. Only load trusted archives.

Run `bun run --cwd packages/raft test run test/integration/spec-compliance.spec.ts -t "recovery archive"`.

## Binary messages

Import `messagePack` from `@usex/raft` and set `new TcpTransport(id, endpoints, 16 * 1024 * 1024, messagePack)` on all peers. The fourth argument defaults to `jsonCodec`. Both codecs use the existing length prefix, RPC checks and base64 snapshot representation. Keep application payloads JSON-compatible for persistence. The wire format is fixed per listener. Coordinate a stopped-cluster cutover because peers do not negotiate codecs.

Run `bun run --cwd packages/raft test run test/integration/wire.spec.ts test/integration/tcp.spec.ts` to exercise both formats on loopback.

## Message compression

Pass `gzipCodec()` for compressed JSON or `gzipCodec(messagePack)` for compressed binary messages as the fourth argument of `TcpTransport`. All peers must agree on both layers. The frame limit applies before and after compression. Gzip runs synchronously on each request and response and can increase latency for small heartbeats. Keep it disabled on paths mixing secrets with attacker-controlled data.

Run `bun run --cwd packages/raft test run test/integration/wire.spec.ts` to check the expanded limit and compressed round trip.

## WebSocket

Use `new WebSocketTransport(id, endpoints, maxFrameBytes, codec)` with the TCP address map, optional limit (16 MiB by default) and matching codecs (JSON by default). Each RPC opens one binary WebSocket at the root path. Clients require a known peer and a running listener. The receiving side closes idle sockets after 30 seconds. Shutdown terminates pending requests. Use a private, trusted network or authenticated tunnel. The built-in endpoint speaks plaintext ws and validates claimed sender IDs without authenticating them.

Run `bun run --cwd packages/raft test run test/integration/websocket.spec.ts` for voting, unknown peer rejection, restart and deadline cancellation.

## gRPC

Configure `new GrpcTransport(id, endpoints, maxFrameBytes, codec, tls)` using the TCP endpoint map. The last three parameters are optional. Defaults are 16 MiB, JSON and insecure channels for private development. Supply matching `{ client, server }` credentials from `@grpc/grpc-js` on secured deployments. Restrict peer access at the network layer. Credentials alone do not bind a claimed Raft ID to a certificate. Channels are cached by peer ID, so restart the transport when addresses change.

The exported `grpcSchema` defines unary `/raft.Transport/Exchange` with Protobuf `Frame { bytes data = 1; }` in both directions. The bytes contain the configured RPC encoding. Both sides must select the same codec. Cancellation propagates to the unary call. Never infer that a cancelled RPC had no effect.

Run `bun run --cwd packages/raft test run test/integration/grpc.spec.ts` for loopback voting, invalid destinations, shutdown, restart and cancellation.

## QUIC

Create `const transport = new QuicTransport(id)` and pass it to the node. Use `transport.attach(peerId, connection)` on each side of an authenticated, dedicated QUIC session. The caller manages certificates, session creation, reconnect and disposal. The interface targets `@matrixai/quic` bidirectional streams. Attach only after checking peer identity. Replacing a session cancels pending streams. Call `detach(peerId)` on disconnect. Stopping the transport detaches all sessions, so reattach after restarting. One stream carries one encoded RPC in each direction, delimited by end of stream. Optional constructor arguments are the frame limit in bytes and the codec.

Run `bun run --cwd packages/raft test run test/integration/quic.spec.ts` for concurrent streams and identity mismatch. The separate Node fixture uses a real loopback UDP session with a disposable server certificate. It assumes one local client and does not verify client certificates. Run from the repository root in a shell with OpenSSL and a platform supported by the native QUIC package.

```sh
bun run --cwd packages/raft build
root="$PWD"
(
  work=$(mktemp -d)
  cd "$work" || exit 1
  echo '{"private":true}' >package.json
  bun add --ignore-scripts @matrixai/quic@2.0.9
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc -subj '/CN=localhost' -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' -days 1 -keyout key.pem -out cert.pem
  cp "$root/packages/raft/test/manual/quic.mjs" run.mjs
  node run.mjs "$root/packages/raft/dist/index.mjs"
)
```

Remove the temporary directory after the run. The native library is optional and is never imported by the core.

## Regional deadlines

Set `config.network.regions = { byNode: { b: "eu", c: "us" }, timeoutMs: { us: 1200 } }` on the sending node. A request to c gets 1200 ms. Destinations without an override retain the default timeout. Overrides are positive integer milliseconds up to 2147483647. Invalid selected overrides fail before dispatch. Configure each source separately for asymmetric links. The override applies to custom RPC deadlines and Redis response waits. Quorum size, election timeouts and the outer replication deadline remain separate. Allow enough time for distant responses when tuning them.

Run `bun run --cwd packages/raft test run test/network/raft-network.spec.ts` for fallback, slow peer and invalid deadline cases.

## Replication bandwidth

Wrap a transport with `new ThrottledTransport(transport, 2 * 1024 * 1024, jsonCodec)` to pace data at 2 MiB/s **per destination**. Match the inner codec to account for compression. The estimate includes encoded request bodies and excludes protocol framing, retries below the transport layer and responses. This controls average dispatch rate. Individual frames may burst at line speed.

Nonempty appends and snapshot transfers queue in order for their estimated transmission duration. Empty heartbeats and election RPCs bypass the queue. Queue time counts toward the request deadline. Set chunk sizes and timeouts so at least one full frame can pass. Cancellation while queued prevents dispatch. Shutdown cancels pending waits.

Run `bun run --cwd packages/raft test run test/integration/throttle.spec.ts` for serialized sends, bypass and cancellation.

## DNS discovery

Use `const endpoints = await discoverSrv("_raft._tcp.example.org")` at startup. Keys default to lowercase target names without a trailing dot. Supply an ID mapper such as `host => host.split(".")[0]!` for unique short hostnames. The optional third parameter replaces the Node SRV resolver. Each target remains individually addressable. DNS priority and weight do not affect Raft elections.

Validate that the expected local and remote IDs exist before constructing the transport. Set `config.peers` from the agreed membership. An empty answer or conflicting addresses for one ID rejects the lookup. Refresh explicitly and keep the last valid map on lookup failures. Changing voters still requires a committed configuration change. Use trusted DNS and authenticated transport.

Run `bun run --cwd packages/raft test run test/integration/srv.spec.ts` with deterministic resolver fixtures.

## Kubernetes discovery

Call `await discoverKubernetes({ namespace: "apps", service: "raft", portName: "rpc" })` for headless service SRV records. Use unique pod hostnames and a named TCP port. Override `clusterDomain` when the suffix differs from `cluster.local`. Avoid a bootstrap dependency on quorum readiness for the initial DNS records.

Alternatively supply `client` with the object-style `DiscoveryV1Api.listNamespacedEndpointSlice` method and permission to list EndpointSlices in that namespace. The adapter follows continuation tokens, selects the requested service, named TCP port and address family (`family: 4` by default, or 6). It ignores terminating and explicitly unready endpoints. Pod hostname or the referenced Pod name provides a stable ID. A lookup returns one endpoint map. Apply the same membership and refresh policy as DNS discovery.

Run `bun run --cwd packages/raft test run test/integration/kubernetes.spec.ts` for headless DNS and paginated API fixtures. Validate service naming, RBAC and readiness separately on the deployment.

## Phase verification

From the repository root with Docker available, run the following against disposable data.

```sh
export TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1
bun run --cwd packages/raft build
bun run --cwd packages/nest build
bun run build
bun run test:types
bun run lint
bun run --cwd packages/raft test run
bun run --cwd packages/nest test run
bun run --cwd packages/nest/playground test
bun run --cwd packages/kv-server test run
bun run --cwd packages/raft/playground test
```

The phase checkpoint passed 282 core tests, 64 NestJS tests, 31 NestJS playground tests, 38 KV tests and 22 Observatory tests. The standalone QUIC smoke test above also passed. Hosted DNS, Kubernetes, native RocksDB, mixed-version deployments and physical durability under power failure remain unverified. S3 backups and orchestrated disaster recovery belong to the production phase.
