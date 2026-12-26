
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
