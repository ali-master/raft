#!/usr/bin/env bash
set -euo pipefail

# Generate the client from this checkout, without contacting a deployed KV server.
bun run --cwd packages/raft build
bun run --cwd packages/kv-server build
(
  temp=$(mktemp -d)
  redis=$(docker run --rm -d -p 127.0.0.1::6379 redis:8-alpine)
  trap 'docker rm -f "$redis" >/dev/null; rm -rf "$temp"' EXIT
  export REDIS_HOST=127.0.0.1 RAFT_NODE_ID=release RAFT_VOTERS=release RAFT_CLUSTER_ID=release
  REDIS_PORT=$(docker port "$redis" 6379/tcp | cut -d: -f2)
  ENCRYPTION_KEY=$(openssl rand -hex 32)
  export REDIS_PORT ENCRYPTION_KEY RAFT_DATA_DIR="$temp/data"
  bun packages/kv-server/openapi.mjs "$temp/openapi.json"
  bun run --cwd packages/kv-server-sdk generate:client -i "$temp/openapi.json"
)
bun run build
bun run test:types
