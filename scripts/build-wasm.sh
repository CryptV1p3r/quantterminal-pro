#!/usr/bin/env bash
# Builds crates/quant-core for the browser and generates the JS bindings consumed by
# packages/quant-wasm (and through it apps/web).
#
#   bash scripts/build-wasm.sh
#
# Needs the wasm-bindgen CLI at exactly the version of the wasm-bindgen crate in Cargo.lock:
#   cargo install wasm-bindgen-cli --version <that version> --locked
set -euo pipefail

cd "$(dirname "$0")/.."

want="$(awk '/^name = "wasm-bindgen"$/ { getline; gsub(/"/, "", $3); print $3; exit }' Cargo.lock)"
if ! command -v wasm-bindgen > /dev/null; then
  echo "wasm-bindgen CLI not found; run: cargo install wasm-bindgen-cli --version ${want} --locked" >&2
  exit 1
fi
have="$(wasm-bindgen --version | awk '{ print $2 }')"
if [[ "${have}" != "${want}" ]]; then
  echo "wasm-bindgen CLI is ${have} but Cargo.lock pins ${want};" \
    "run: cargo install wasm-bindgen-cli --version ${want} --locked --force" >&2
  exit 1
fi

cargo build -p quant-core --target wasm32-unknown-unknown --no-default-features --features wasm \
  --profile release-wasm
out=packages/quant-wasm/pkg
rm -rf "${out}"
wasm-bindgen --target web --out-dir "${out}" --out-name quant_core \
  target/wasm32-unknown-unknown/release-wasm/quant_core.wasm
printf 'built %s (%s bytes of wasm)\n' "${out}" "$(wc -c < "${out}/quant_core_bg.wasm")"
