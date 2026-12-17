# apps/desktop: Tauri v2 desktop shell

A native window around the `apps/web` workstation. The release build embeds the production web
build (`apps/web/dist`), so the app opens, charts, computes indicators and runs Rust/WASM
backtests with the network off: it is the same `quant-core` WASM build the browser loads, not a
second engine.

## Security model

* **No native capabilities.** There is no `capabilities/` file, so every Tauri IPC command is
  refused: the page cannot touch the file system, a shell or the OS beyond what a browser page
  can. File import still works through the WebView's own file picker.
* **Content Security Policy** (`tauri.conf.json`): scripts only from the bundle (plus
  `wasm-unsafe-eval` for the core and `unsafe-eval` for Pyodide strategies), no plugins, no
  framing. `connect-src` allows `http(s)`/`ws(s)` so the shell can reach an OMS the user names.
* The OMS token is typed into a panel and stays in page memory, exactly as in the browser.
  The OMS accepts the shell's origin only when `server.cors_origins` lists it:
  `tauri://localhost` on macOS and Linux, `http://tauri.localhost` on Windows
  (`scripts/start.sh` writes both).

## Platform notes

* **Lake persistence.** Browsers keep the DuckDB lake in the Origin Private File System. Linux
  WebKitGTK has no `navigator.storage`, so there the lake saves itself as Parquet snapshots in
  IndexedDB after each write and restores them at start (`apps/web/src/data/snapshot.ts`). The
  workspace panel says which store is in use.
* **No service worker in the shell.** Assets come from the bundle, so there is nothing to cache;
  the workspace panel reports the shell as `bundled`. Web Push needs a service worker, so
  smart alerts reach the desktop app through webhooks instead.
* Drawings, comments and offline paper orders use IndexedDB (`y-indexeddb`) as in the browser
  and reconcile with the OMS through the same Yjs documents on reconnect.

## Build and run

Linux needs the WebKitGTK 4.1 development packages (`libwebkit2gtk-4.1-dev`, `libssl-dev`,
`libayatana-appindicator3-dev`, `librsvg2-dev`); macOS and Windows need nothing extra.

```bash
pnpm --filter @quantterminal/desktop app:dev      # window on the Vite dev server (:5173)
pnpm --filter @quantterminal/web build
cargo build --release --features tauri/custom-protocol \
  --manifest-path apps/desktop/src-tauri/Cargo.toml   # embeds apps/web/dist
pnpm --filter @quantterminal/desktop app:bundle   # installers (deb, AppImage, dmg, msi)
```

`cargo check` without `tauri/custom-protocol` builds the dev configuration, which does not need
`apps/web/dist`.

## Smoke test

`e2e/smoke.ts` drives the release binary through `tauri-driver` and WebKitWebDriver
(`cargo install tauri-driver --version 2.2.0 --locked`; `webkit2gtk-driver` on Debian/Ubuntu):
it imports 600 bars, adds an indicator, runs a WASM backtest, checks that every resource came
from the bundle, restarts the app and requires the bars to still be in the lake. `verify.sh`
runs it under `xvfb-run` when there is no display:

```bash
xvfb-run -a node apps/desktop/e2e/smoke.ts
```
