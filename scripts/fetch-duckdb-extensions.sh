#!/usr/bin/env bash
# Puts the DuckDB-WASM extensions the browser lake loads (json, parquet) under
# apps/web/public/duckdb-extensions/<duckdb version>/<platform>/ so the web app serves them itself
# and works offline. Every file must match the sha256 pinned in apps/web/duckdb-extensions.lock.json.
#
#   bash scripts/fetch-duckdb-extensions.sh            # fetch missing files, verify all
#   bash scripts/fetch-duckdb-extensions.sh --update   # re-pin after upgrading @duckdb/duckdb-wasm
#
# Needs network access to extensions.duckdb.org (only when a file is missing).
set -euo pipefail

cd "$(dirname "$0")/.."
WEB=apps/web
LOCK="$WEB/duckdb-extensions.lock.json"
EXTENSIONS=(json parquet)
# The browser lake instantiates DuckDB-WASM's "base" bundle, whose extension platform is wasm_eh.
PLATFORM=wasm_eh

# DuckDB core version compiled into the installed @duckdb/duckdb-wasm.
VERSION="$(cd "$WEB" && node -e '
const path = require("path");
const duckdb = require("@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs");
(async () => {
  const dist = path.dirname(require.resolve("@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs"));
  const db = await duckdb.createDuckDB(
    { base: { mainModule: path.join(dist, "duckdb-base.wasm"), mainWorker: path.join(dist, "duckdb-node-base.worker.cjs") } },
    new duckdb.VoidLogger(), duckdb.NODE_RUNTIME);
  await db.instantiate(() => {});
  db.open({});
  process.stdout.write(String(db.connect().query("SELECT version() AS v").toArray()[0].toJSON().v));
})();
' 2>/dev/null)"
[[ "$VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "could not read the DuckDB-WASM version (got '$VERSION')" >&2; exit 1; }

DEST="$WEB/public/duckdb-extensions/$VERSION/$PLATFORM"
mkdir -p "$DEST"

pinned() { # extension -> pinned sha256 for this version/platform, or empty
  node -e '
const fs = require("fs");
const [lock, version, platform, name] = process.argv.slice(1);
if (!fs.existsSync(lock)) process.exit(0);
const pins = JSON.parse(fs.readFileSync(lock, "utf8"));
if (pins.duckdb === version && pins.platform === platform) process.stdout.write(pins.sha256[name] ?? "");
' "$LOCK" "$VERSION" "$PLATFORM" "$1"
}

declare -A SUMS
for name in "${EXTENSIONS[@]}"; do
  file="$DEST/$name.duckdb_extension.wasm"
  expected="$(pinned "$name")"
  if [[ ! -f "$file" ]] || [[ -n "$expected" && "$(sha256sum "$file" | cut -d' ' -f1)" != "$expected" ]]; then
    url="https://extensions.duckdb.org/$VERSION/$PLATFORM/$name.duckdb_extension.wasm"
    echo "fetching $url"
    curl -fsSL --retry 3 -o "$file.part" "$url"
    mv "$file.part" "$file"
  fi
  actual="$(sha256sum "$file" | cut -d' ' -f1)"
  if [[ "${1:-}" != "--update" ]]; then
    if [[ -z "$expected" ]]; then
      echo "no pinned sha256 for $name at $VERSION/$PLATFORM; run with --update to pin" >&2
      exit 1
    fi
    if [[ "$actual" != "$expected" ]]; then
      rm -f "$file"
      echo "$name: sha256 $actual does not match the pinned $expected" >&2
      exit 1
    fi
  fi
  SUMS[$name]="$actual"
done

if [[ "${1:-}" == "--update" ]]; then
  node -e '
const fs = require("fs");
const [lock, version, platform, ...pairs] = process.argv.slice(1);
const sha256 = {};
for (const pair of pairs) { const [k, v] = pair.split("="); sha256[k] = v; }
fs.writeFileSync(lock, JSON.stringify({ duckdb: version, platform, sha256 }, null, 2) + "\n");
' "$LOCK" "$VERSION" "$PLATFORM" $(for n in "${EXTENSIONS[@]}"; do echo "$n=${SUMS[$n]}"; done)
  echo "pinned ${EXTENSIONS[*]} for DuckDB $VERSION ($PLATFORM) in $LOCK"
else
  echo "DuckDB $VERSION extensions ready in $DEST"
fi
