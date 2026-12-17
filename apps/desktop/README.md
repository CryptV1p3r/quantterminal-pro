# apps/desktop: Tauri v2 shell (Phase 6)

Reserved for the offline-first Tauri v2 desktop shell that wraps `apps/web` and links
`crates/quant-core` natively. Per the phased roadmap it is built in Phase 6, together with the
PWA/OPFS offline cache and CRDT reconciliation. It is not a pnpm or Cargo workspace member yet,
so no unbuilt code sits in the verification gates.
