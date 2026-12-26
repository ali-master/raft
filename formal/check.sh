#!/bin/sh
set -eu
: "${TLA_JAR:?Set TLA_JAR to an absolute path to tla2tools.jar}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$(dirname "$0")"
cp Raft.cfg Raft.tla "$work"
cd "$work"
check_model() {
  java -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC -workers 2 -config "$1" Raft.tla
}
check_model Raft.cfg
# A broken quorum must produce an election counterexample.
sed 's/Quorum = 2/Quorum = 1/' Raft.cfg > Unsafe.cfg
if check_model Unsafe.cfg > counterexample.log 2>&1; then
  echo "TLC accepted the unsafe quorum" >&2
  exit 1
fi
grep -q 'Invariant ElectionSafety is violated' counterexample.log
echo "Negative control passed. TLC rejected the unsafe quorum."
