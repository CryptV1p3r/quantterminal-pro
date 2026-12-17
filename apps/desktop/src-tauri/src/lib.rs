//! QuantTerminal Pro's desktop shell: a Tauri v2 window over the web workstation.
//!
//! Release builds embed `apps/web/dist` and serve it from Tauri's own protocol, so the whole
//! workstation (charts, indicators, the WebAssembly quant core, DuckDB-WASM and Pyodide) loads
//! with no network at all. The browser lake, drawings and queued paper orders persist in the
//! WebView's storage under the app's data directory and reconcile with the OMS through the same
//! CRDT documents as the browser when a connection returns.
//!
//! The shell grants the page no native capabilities: the crate defines no capability file, so
//! every IPC call from the page is refused (no shell, file system or process access). The OMS is
//! reached over HTTP and WebSocket like any browser, with its bearer token in page memory only.

/// Builds and runs the application until its last window closes.
pub fn run() -> tauri::Result<()> {
    tauri::Builder::default().run(tauri::generate_context!())
}
