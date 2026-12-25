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
  already have is between them, and the server cannot end it: it writes each change into the `access` map of the room's comments
  document, and the browsers that stay end their links (`src/collab/access.ts`, `direct.ts`, `Huddle.dropUser`).
* y-webrtc's `destroy()` leaves its signaling socket open, and the next provider for the same address shares it: `DirectLinks`
  calls `disconnect()` first. It offers no subprotocols either, so its token goes in the first message (`type: 'auth'`).
* What waits for a connection is counted in bytes (`Outbox` in `collab.py`), not only in messages: one update may have 4 MiB. A document's
  connection over the limit is closed with 4000, one over the number per user with 1013: y-websocket connects again after those,
  never after a code from 4400 to 4499.
* A huddle's peer id is the sender's own claim and only the user id is stamped by the server, so links are kept by both together.
* A workspace belongs to one user of one OMS (`src/offline/workspaceKey.ts`): user ids are the OMS's own, and every administrator
  is `admin`. A reload or a refused token keeps it open for offline work, signing out goes back to the local one.
* Drawings of a room are other people's: `drawingSync.ts` takes 2,000 at most, the same number as the OMS (`MAX_ROOM_DRAWINGS`),
  and price alerts never follow them.
* An edit that does not fit a document is dropped and answered with the protocol's "permission denied" message; `onRefused` (`src/collab/refused.ts`)
  hears it and the panel says that the room or the workspace is full. The connection takes no more edits after that one, a new one does.
