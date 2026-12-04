#!/bin/sh
set -eu
task_generated="$(mktemp)"
trap 'rm -f "$task_generated"' EXIT
cargo run --locked -p desktop-link-protocol --bin generate-types -- "$task_generated"
cmp "$task_generated" generated/protocol.ts
echo 'Generated TypeScript matches the formal Protobuf descriptor.'
