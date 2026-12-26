#!/bin/sh
set -eu
cd "$(dirname "$0")"
helm lint chart
helm template orders chart --include-crds --set operator.image=custom:v2 | grep -q 'image: "custom:v2"'
result=$(helm template orders chart --set operator.enabled=false,replicas=5)
echo "$result" | grep -q 'replicas: 5'
if echo "$result" | grep -q 'kind: Deployment'; then exit 1; fi
if helm template orders chart --set replicas=4 >/dev/null 2>&1; then exit 1; fi
