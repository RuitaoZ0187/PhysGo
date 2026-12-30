#!/usr/bin/env bash
# Build only the installed terminal product's kernel. No Pi CLI/RPC bundle or catalog download.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
data=packages/ai/src/providers/data
# The release pins the bundled catalog. A previous distribution
# is a portable offline catalog input, never a source for compiled kernel code.
if [[ ! -d "$data" ]]; then
  : "${MODEL_DATA_DIR:?Set MODEL_DATA_DIR to the approved runtime/packages/ai/dist/providers/data directory}"
  [[ -f "$MODEL_DATA_DIR/.manifest.json" ]] || { echo "Missing model manifest" >&2; exit 1; }
  mkdir -p "$data"
  cp -- "$MODEL_DATA_DIR"/.manifest.json "$MODEL_DATA_DIR"/*.json "$data/"
fi
# Pin the full manifest, including the digest of each shard. The ai build checks
# the schema, provider wrappers and file hashes before copying the resources.
echo "c6b7a895c5e6501a7aa36ccca27bdcf67172579eb334767c7b80e82bd281083a  $data/.manifest.json" | sha256sum --check -
for package in telemetry schema tui codemode mcp ai agent coding-agent; do
  case "$package" in
    ai) task=build:offline ;;
    coding-agent) task=build:unbundled ;;
    *) task=build ;;
  esac
  npm --prefix "packages/$package" run "$task"
done
