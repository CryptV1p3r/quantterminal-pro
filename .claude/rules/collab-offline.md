---
paths:
  - "apps/web/src/{collab,offline}/**"
  - "services/oms-engine/src/quantterminal_oms/{collab,workspace,auth,identity}.py"
---

# Chart rooms and the offline workspace

Paths that start with `src/` or `e2e/` are in `apps/web`.

* Yjs deletions leave a document's state vector unchanged. Ask `doc.observe` what an update
  changed; comparing `get_state()` before and after dropped every shared deletion.
* Yjs numbers are doubles: pycrdt hands the OMS `1.0` for an integer the browser wrote, so the
  workspace reconciler turns whole floats back into ints before validating a bracket. Shared
  drawings are a flat `Y.Map` keyed by drawing id (one entry per drawing) so concurrent edits
  of different drawings never conflict.
* Browsers do not expose a WebSocket handshake's HTTP status, so `/v1/collab` accepts the
  socket and closes it with code 4403 when the caller may not open the document.
* y-webrtc peers get an awareness instance of their own that is never displayed (names and
  roles come only from the server-stamped WebSocket awareness); providers use
  `disableBc: true`, so tabs of one browser do not bypass the server's role checks.
* y-websocket only notices a dead socket after its 30 s message timeout. The offline workspace
  drops and resumes its socket on the window's `offline`/`online` events (Chrome's offline
  emulation leaves open WebSockets alone, so the E2E depends on it).
* Never put side effects in a React state updater: React may run it later, or twice.
  `useCollab.leave()` once destroyed the next room's drawing sync from inside `setSession`,
  so a member promoted to co-editor (which rejoins) stopped syncing.
* A token is checked when a socket opens, so every open socket also listens for changes of access (`Identity.listen`): `/v1/stream`
  closes with 4401, rooms and signaling drop the peer. A new long-lived connection needs the same. A WebRTC link that two browsers
  already have is between them, and the server cannot end it.
