#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
id=$(docker run --rm -d -p 127.0.0.1::9000 -e MINIO_ROOT_USER=testonly -e MINIO_ROOT_PASSWORD=testonly123 nhost/minio:RELEASE.2025-02-28T09-55-16Z server /data)
trap 'docker stop "$id" >/dev/null' EXIT
export RAFT_TEST_MINIO=$(docker port "$id" 9000/tcp | cut -d: -f2)
bun run --cwd packages/raft test run test/integration/s3.spec.ts
