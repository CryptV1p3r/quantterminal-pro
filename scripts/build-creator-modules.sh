#!/usr/bin/env bash
# Builds the sample marketplace modules (crates/creator-modules) for wasm32-unknown-unknown and
# copies them to fixtures/marketplace/. The build is reproducible: verify.sh rebuilds them and
# requires the committed binaries to be unchanged.
set -euo pipefail
cd "$(dirname "$0")/.."
cargo build --quiet --release --target wasm32-unknown-unknown \
  --manifest-path crates/creator-modules/Cargo.toml
mkdir -p fixtures/marketplace
for name in qt_zscore qt_ema_cross; do
  cp "crates/creator-modules/target/wasm32-unknown-unknown/release/${name}.wasm" \
    "fixtures/marketplace/${name}.wasm"
done
chmod 644 fixtures/marketplace/*.wasm
ls -l fixtures/marketplace/*.wasm
