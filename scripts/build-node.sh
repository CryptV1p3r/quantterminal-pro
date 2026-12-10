#!/usr/bin/env bash
# Builds the Node.js native addon of quant-core (crates/quant-node, napi-rs) in release mode and
# places it where @quantterminal/quant-node loads it: packages/quant-node/native/quant_core.node.
#
#   bash scripts/build-node.sh
set -euo pipefail

cd "$(dirname "$0")/.."

cargo build --release -p quant-node

case "$(uname -s)" in
  Linux*) lib=libquant_node.so ;;
  Darwin*) lib=libquant_node.dylib ;;
  MINGW* | MSYS* | CYGWIN*) lib=quant_node.dll ;;
  *) echo "unsupported platform $(uname -s)" >&2; exit 1 ;;
esac

target_dir="$(cargo metadata --format-version 1 --no-deps | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).target_directory))')"
dest=packages/quant-node/native
mkdir -p "$dest"
# Copy to a temporary name and rename, so a running process never maps a half-written file.
cp "$target_dir/release/$lib" "$dest/.quant_core.node.tmp"
mv "$dest/.quant_core.node.tmp" "$dest/quant_core.node"
echo "built $dest/quant_core.node"
