"""Multiplayer chart rooms: Yjs documents served over the y-websocket protocol, comment threads
written by the server, and WebRTC signaling for y-webrtc and voice huddles.

**Documents.** Every shared document is a Yjs CRDT that the OMS keeps in memory with
:mod:`pycrdt` (the Rust ``yrs`` port of Yjs) and persists as an update log in its SQLite
database. Browsers connect with ``WebsocketProvider(url + "/v1/collab", name, doc,
{protocols})``, the token among the protocols. Three kinds of documents exist:

* ``room:<id>``: a chart room (symbol, timeframe, shared drawings). Members with the ``edit``
  role write to it; updates from ``view`` members are dropped, so a viewer can follow every
  stroke but never change one.
* ``room:<id>:comments``: the room's comment threads, anchored to an exact ``(price, ts)``
  point. Every client reads it and no client writes it: threads and replies go through the
  REST routes, which stamp the author from the caller's token, so a comment can never be
  attributed to someone else. Its ``access`` map says when a member's access last changed: a
  WebRTC link between two browsers is out of the server's reach, so the browsers that stay
  read it and end their links with whoever left.
* ``workspace:<user>``: a user's own offline queue (paper orders and alerts made while the
  browser was offline), reconciled by :mod:`quantterminal_oms.workspace`.

**Presence.** Awareness messages (cursors, crosshairs, selections) are relayed to the other
members of the room, but the server overwrites each state's ``user`` field with the caller's
identity and role and lets a connection speak only for the awareness client ids it introduced,
so nobody can appear under another name.

**Signaling.** ``/v1/collab/signal`` speaks the y-webrtc signaling protocol (``subscribe``,
``unsubscribe``, ``publish``, ``ping``), after an ``auth`` message with the token. Only
``edit`` members may join a room's y-webrtc topic ``room:<id>`` (a WebRTC peer can write to the
document directly, bypassing the role check), while every member may join the voice huddle topic
``huddle:<id>``; the server stamps each huddle message with its sender. Audio itself flows peer
to peer.

**Memory.** What waits for a connection is limited in bytes, so a client that stops reading costs
the server a few megabytes at most: a document's connection is closed (the browser connects again
and gets the document), a signaling connection loses its oldest messages. A presence state is
small, and a user holds a limited number of connections.

**Storage.** A document, all documents of one user and the rooms they own are limited in size. An
edit that does not fit is dropped like a viewer's, and its connection is told so (the protocol's
"permission denied" message).
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import re
import secrets
import sqlite3
import threading
from collections import Counter
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from fastapi import WebSocket
from pycrdt import Array, Doc, Map, merge_updates
from pydantic import BaseModel, ConfigDict

from .identity import ADMIN_ID, Identity, Principal, UnknownUserError

Role = Literal["view", "edit"]

MESSAGE_SYNC = 0
MESSAGE_AWARENESS = 1
MESSAGE_AUTH = 2
MESSAGE_QUERY_AWARENESS = 3
SYNC_STEP1 = 0
SYNC_STEP2 = 1
SYNC_UPDATE = 2

MAX_MESSAGE_BYTES = 4 << 20
MAX_SIGNAL_BYTES = 256 << 10
MAX_WAITING_BYTES = 4 << 20
MAX_WAITING_SIGNAL_BYTES = 1 << 20
MAX_PRESENCE_BYTES = 16 << 10
MAX_CONNECTIONS = 64
"""Per user, documents and signaling together: a browser tab in a room holds four or five."""
COMPACT_AFTER = 200
MAX_DOC_BYTES = 8 << 20
"""Stored updates of one document. A chart room with 2,000 drawings takes about one megabyte."""
MAX_OWNER_BYTES = 64 << 20
"""All documents of one user: their workspace and the rooms they own, whoever writes there."""
OWNER_CHECK_BYTES = 256 << 10
"""A document asks for its owner's total each time it has grown by this much."""
MAX_ROOMS = 100
"""Rooms one user owns."""
MAX_COMMENT_BYTES = 12_000
"""What a comment or thread can add to its document at most."""
MAX_COMMENT_CHARS = 2_000
MAX_ROOM_NAME = 80
MAX_ROOM_DRAWINGS = 2_000
"""Every member's browser draws all of a room's drawings (the web app stops at the same number)."""

_ROOM_ID = re.compile(r"^[a-z0-9]{16}$")
_DOC = re.compile(r"^(room):([a-z0-9]{16})(:comments)?$|^(workspace):([A-Za-z0-9_]{1,40})$")

_SCHEMA = """
CREATE TABLE IF NOT EXISTS rooms (
    room_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS room_members (
    room_id TEXT NOT NULL REFERENCES rooms (room_id),
    user_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('view', 'edit')),
    added_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, user_id)
);
CREATE INDEX IF NOT EXISTS room_members_user ON room_members (user_id);
CREATE TABLE IF NOT EXISTS doc_updates (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    doc TEXT NOT NULL,
    ts INTEGER NOT NULL,
    data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS doc_updates_doc ON doc_updates (doc, seq);
"""


class CollabError(ValueError):
    """A collaboration request the server refuses."""


class UnknownRoomError(KeyError):
    """No room with that id (or the caller is not a member)."""


class ForbiddenError(PermissionError):
    """The caller's role does not allow the action."""


# -- lib0 encoding (the wire format of y-protocols) ----------------------------------------------


def write_var_uint(value: int) -> bytes:
    out = bytearray()
    while value > 0x7F:
        out.append(0x80 | (value & 0x7F))
        value >>= 7
    out.append(value)
    return bytes(out)


def write_var_bytes(data: bytes) -> bytes:
    return write_var_uint(len(data)) + data


def write_var_string(text: str) -> bytes:
    return write_var_bytes(text.encode("utf-8"))


class Reader:
    """Reads lib0-encoded values; raises :class:`CollabError` on truncated input."""

    def __init__(self, data: bytes) -> None:
        self.data = data
        self.pos = 0

    def var_uint(self) -> int:
        value = 0
        shift = 0
        while True:
            if self.pos >= len(self.data) or shift > 63:
                raise CollabError("malformed message")
            byte = self.data[self.pos]
            self.pos += 1
            value |= (byte & 0x7F) << shift
            shift += 7
            if byte < 0x80:
                return value

    def var_bytes(self) -> bytes:
        size = self.var_uint()
        end = self.pos + size
        if end > len(self.data):
            raise CollabError("malformed message")
        chunk = self.data[self.pos : end]
        self.pos = end
        return chunk

    def var_string(self) -> str:
        try:
            return self.var_bytes().decode("utf-8")
        except UnicodeDecodeError:
            raise CollabError("malformed string") from None


def sync_message(kind: int, payload: bytes) -> bytes:
    return bytes([MESSAGE_SYNC]) + write_var_uint(kind) + write_var_bytes(payload)


def awareness_message(entries: list[tuple[int, int, str]]) -> bytes:
    body = write_var_uint(len(entries))
    for client, clock, state in entries:
        body += write_var_uint(client) + write_var_uint(clock) + write_var_string(state)
    return bytes([MESSAGE_AWARENESS]) + write_var_bytes(body)


def parse_awareness(update: bytes) -> list[tuple[int, int, Any]]:
    reader = Reader(update)
    entries = []
    for _ in range(reader.var_uint()):
        client = reader.var_uint()
        clock = reader.var_uint()
        try:
            state = json.loads(reader.var_string())
        except json.JSONDecodeError:
            raise CollabError("malformed awareness state") from None
        entries.append((client, clock, state))
    return entries


# -- models -------------------------------------------------------------------------------------


class Member(BaseModel):
    model_config = ConfigDict(extra="forbid")

    user_id: str
    name: str
    role: Role
    added_at: int


class Room(BaseModel):
    model_config = ConfigDict(extra="forbid")

    room_id: str
    name: str
    owner_id: str
    created_at: int
    role: Role
    """The caller's role."""
    members: list[Member]
    doc: str
    comments_doc: str


# -- live documents ------------------------------------------------------------------------------


class Outbox[Message: bytes | str](asyncio.Queue[Message]):
    """What waits to be sent to one connection, with its size."""

    waiting = 0

    def _put(self, item: Message) -> None:
        super()._put(item)
        self.waiting += len(item)

    def _get(self) -> Message:
        item = super()._get()
        self.waiting -= len(item)
        return item

    def takes(self, message: Message, limit: int) -> bool:
        """Whether ``message`` fits. One message alone always does: a document arrives whole."""
        return self.empty() or (not self.full() and self.waiting + len(message) <= limit)

    def clear(self) -> None:
        while not self.empty():
            self.get_nowait()


@dataclass(eq=False)
class Peer:
    """One WebSocket connection to a document."""

    principal: Principal
    role: Role
    readonly: bool
    outbox: Outbox[bytes] = field(default_factory=lambda: Outbox(maxsize=4_096))
    client_ids: set[int] = field(default_factory=set)
    refused: bool = False
    """An edit of this connection did not fit; later ones may build on it."""
    closed: bool = False
    close_code: int = 4000

    def send(self, message: bytes) -> None:
        if self.closed:
            return
        if not self.outbox.takes(message, MAX_WAITING_BYTES):
            # A client this far behind cannot catch up from a partial stream: drop it and let
            # the provider reconnect and resync from the document.
            self.stop(self.close_code)
            return
        self.outbox.put_nowait(message)

    def stop(self, code: int) -> None:
        """Ends the connection; what is still queued for it is not sent."""
        self.closed, self.close_code = True, code
        self.outbox.clear()
        self.outbox.put_nowait(b"")  # wakes the sender


@dataclass(eq=False)
class LiveDoc:
    name: str
    doc: Doc[Any]
    peers: set[Peer] = field(default_factory=set)
    awareness: dict[int, tuple[int, str, Peer]] = field(default_factory=dict)
    stored: int = 0
    """Bytes of its updates in the database."""
    compacted: int = 0
    """``stored`` after the updates were last merged into one."""
    counted: int = 0
    """``stored`` when the owner's total was last looked at."""


UpdateListener = Callable[[str, Doc[Any], Principal | None], None]


class Collab:
    """Rooms, their documents and the signaling hub."""

    def __init__(self, path: str | Path, identity: Identity, *, clock: Callable[[], int]) -> None:
        self.identity = identity
        self.clock = clock
        self._lock = threading.Lock()
        self._con = sqlite3.connect(str(path), isolation_level=None, check_same_thread=False)
        self._con.execute("PRAGMA busy_timeout=5000")
        self._con.execute("PRAGMA foreign_keys=ON")
        with self._transaction() as con:
            for statement in _SCHEMA.split(";"):
                if statement.strip():
                    con.execute(statement)
        self._docs: dict[str, LiveDoc] = {}
        self._topics: dict[str, set[_SignalPeer]] = {}
        self._signal_peers: set[_SignalPeer] = set()
        self._connections: Counter[str] = Counter()
        self._listeners: list[tuple[str, UpdateListener]] = []
        self._unlisten = identity.listen(self.disconnect)

    def close(self) -> None:
        self._unlisten()
        with self._lock:
            self._con.close()

    @contextmanager
    def _transaction(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            self._con.execute("BEGIN IMMEDIATE")
            try:
                yield self._con
            except BaseException:
                self._con.execute("ROLLBACK")
                raise
            self._con.execute("COMMIT")

    # -- rooms -------------------------------------------------------------------------------------

    def create_room(self, principal: Principal, name: str) -> Room:
        name = name.strip()
        if not 1 <= len(name) <= MAX_ROOM_NAME:
            raise CollabError(f"a room name has 1 to {MAX_ROOM_NAME} characters")
        room_id = secrets.token_hex(8)
        now = self.clock()
        with self._transaction() as con:
            (owned,) = con.execute(
                "SELECT count(*) FROM rooms WHERE owner_id = ?", (principal.user_id,)
            ).fetchone()
            if owned >= MAX_ROOMS and not principal.admin:
                raise CollabError(f"you own {owned} rooms, the most one user can have")
            con.execute(
                "INSERT INTO rooms (room_id, name, owner_id, created_at) VALUES (?, ?, ?, ?)",
                (room_id, name, principal.user_id, now),
            )
            con.execute(
                "INSERT INTO room_members (room_id, user_id, role, added_at)"
                " VALUES (?, ?, 'edit', ?)",
                (room_id, principal.user_id, now),
            )
        return self.room(principal, room_id)

    def role(self, principal: Principal, room_id: str) -> Role | None:
        """The caller's role in a room (the administrator edits every room)."""
        with self._lock:
            exists = self._con.execute(
                "SELECT 1 FROM rooms WHERE room_id = ?", (room_id,)
            ).fetchone()
            if exists is None:
                return None
            if principal.admin:
                return "edit"
            row = self._con.execute(
                "SELECT role FROM room_members WHERE room_id = ? AND user_id = ?",
                (room_id, principal.user_id),
            ).fetchone()
        return None if row is None else row[0]

    def _name(self, user_id: str) -> str:
        try:
            return self.identity.name_of(user_id)
        except UnknownUserError:
            return user_id

    def room(self, principal: Principal, room_id: str) -> Room:
        role = self.role(principal, room_id) if _ROOM_ID.match(room_id) else None
        if role is None:
            raise UnknownRoomError(room_id)
        with self._lock:
            row = self._con.execute(
                "SELECT name, owner_id, created_at FROM rooms WHERE room_id = ?", (room_id,)
            ).fetchone()
            members = self._con.execute(
                "SELECT user_id, role, added_at FROM room_members WHERE room_id = ?"
                " ORDER BY added_at, user_id",
                (room_id,),
            ).fetchall()
        return Room(
            room_id=room_id,
            name=row[0],
            owner_id=row[1],
            created_at=row[2],
            role=role,
            members=[
                Member(user_id=m[0], name=self._name(m[0]), role=m[1], added_at=m[2])
                for m in members
            ],
            doc=f"room:{room_id}",
            comments_doc=f"room:{room_id}:comments",
        )

    def rooms(self, principal: Principal) -> list[Room]:
        with self._lock:
            if principal.admin:
                rows = self._con.execute(
                    "SELECT room_id FROM rooms ORDER BY created_at DESC"
                ).fetchall()
            else:
                rows = self._con.execute(
                    "SELECT r.room_id FROM rooms r JOIN room_members m ON m.room_id = r.room_id"
                    " WHERE m.user_id = ? ORDER BY r.created_at DESC",
                    (principal.user_id,),
                ).fetchall()
        return [self.room(principal, r[0]) for r in rows]

    def _manage(self, principal: Principal, room_id: str) -> None:
        room = self.room(principal, room_id)
        if not (principal.admin or room.owner_id == principal.user_id):
            raise ForbiddenError("only the room's owner manages its members")

    def set_member(self, principal: Principal, room_id: str, user_id: str, role: Role) -> Room:
        self._manage(principal, room_id)
        if user_id != ADMIN_ID:
            self.identity.get(user_id)  # raises UnknownUserError
        with self._transaction() as con:
            owner = con.execute(
                "SELECT owner_id FROM rooms WHERE room_id = ?", (room_id,)
            ).fetchone()
            if owner[0] == user_id and role != "edit":
                raise CollabError("the owner always edits the room")
            con.execute(
                "INSERT INTO room_members (room_id, user_id, role, added_at) VALUES (?, ?, ?, ?)"
                " ON CONFLICT (room_id, user_id) DO UPDATE SET role = excluded.role",
                (room_id, user_id, role, self.clock()),
            )
        self._reassess(f"room:{room_id}")
        self._announce(room_id, user_id, ended=False)
        return self.room(principal, room_id)

    def remove_member(self, principal: Principal, room_id: str, user_id: str) -> Room:
        self._manage(principal, room_id)
        with self._transaction() as con:
            owner = con.execute(
                "SELECT owner_id FROM rooms WHERE room_id = ?", (room_id,)
            ).fetchone()
            if owner[0] == user_id:
                raise CollabError("the owner cannot leave the room")
            con.execute(
                "DELETE FROM room_members WHERE room_id = ? AND user_id = ?", (room_id, user_id)
            )
        self._reassess(f"room:{room_id}")
        self._announce(room_id, user_id, ended=True)
        return self.room(principal, room_id)

    def _announce(self, room_id: str, user_id: str, *, ended: bool) -> None:
        """Tells the browsers in a room that a member's access changed. ``ended`` says that every
        connection of that member was closed; ``change`` makes each announcement a new value."""
        with self._lock:
            row = self._con.execute(
                "SELECT role FROM room_members WHERE room_id = ? AND user_id = ?",
                (room_id, user_id),
            ).fetchone()
        entry = {
            "role": None if row is None else row[0],
            "ended": ended,
            "change": secrets.token_hex(4),
        }

        def change(doc: Doc[Any]) -> None:
            doc.get("access", type=Map)[user_id] = entry

        self.write(f"room:{room_id}:comments", change)

    def _reassess(self, prefix: str) -> None:
        """Applies a membership change to open connections: a demoted editor becomes read-only
        and a removed member is disconnected."""
        for name, live in list(self._docs.items()):
            if not name.startswith(prefix):
                continue
            for peer in list(live.peers):
                access = self.access(peer.principal, name)
                if access is None:
                    peer.stop(4000)
                else:
                    peer.role, peer.readonly = access
        for topic, peers in self._topics.items():
            if topic.split(":", 1)[1] != prefix.split(":", 1)[1]:
                continue
            for signal_peer in list(peers):
                if not self._may_signal(signal_peer.principal, topic):
                    peers.discard(signal_peer)

    def disconnect(self, user_id: str) -> None:
        """Ends every connection of a user whose token, accounts or ``disabled`` flag changed:
        a client that still has access connects again."""
        for live in list(self._docs.values()):
            for peer in list(live.peers):
                if peer.principal.user_id == user_id:
                    peer.stop(4401)
        for signal_peer in list(self._signal_peers):
            if signal_peer.principal.user_id == user_id:
                for peers in self._topics.values():
                    peers.discard(signal_peer)
                signal_peer.stop()
        with self._lock:
            member_of = self._con.execute(
                "SELECT room_id FROM room_members WHERE user_id = ?", (user_id,)
            ).fetchall()
        for (room_id,) in member_of:
            self._announce(room_id, user_id, ended=True)

    # -- access ------------------------------------------------------------------------------------

    def access(self, principal: Principal, doc_name: str) -> tuple[Role, bool] | None:
        """``(role, readonly)`` of the caller on a document, ``None`` without access."""
        match = _DOC.match(doc_name)
        if match is None:
            return None
        if match.group(1) == "room":
            role = self.role(principal, match.group(2))
            if role is None:
                return None
            if match.group(3):
                return role, True
            return role, role != "edit"
        owner = match.group(5)
        if principal.admin or principal.user_id == owner:
            return "edit", False
        return None

    # -- documents ---------------------------------------------------------------------------------

    def _load(self, name: str) -> LiveDoc:
        live = self._docs.get(name)
        if live is not None:
            return live
        doc: Doc[Any] = Doc()
        with self._lock:
            rows = self._con.execute(
                "SELECT data FROM doc_updates WHERE doc = ? ORDER BY seq", (name,)
            ).fetchall()
        for (data,) in rows:
            doc.apply_update(data)
        live = LiveDoc(name=name, doc=doc, stored=sum(len(data) for (data,) in rows))
        if len(rows) > COMPACT_AFTER:
            self._compact(live)
        self._docs[name] = live
        return live

    def _compact(self, live: LiveDoc) -> None:
        """Replaces the document's stored updates with one that has its present state."""
        merged = live.doc.get_update()
        with self._transaction() as con:
            con.execute("DELETE FROM doc_updates WHERE doc = ?", (live.name,))
            con.execute(
                "INSERT INTO doc_updates (doc, ts, data) VALUES (?, ?, ?)",
                (live.name, self.clock(), merged),
            )
        live.stored = live.compacted = len(merged)

    def _fits(self, live: LiveDoc, size: int) -> bool:
        """Whether ``size`` more bytes may be stored for a document."""
        if live.stored + size > MAX_DOC_BYTES:
            # Merging takes time, so only when a good part of the log came since the last time.
            if live.stored - live.compacted > MAX_DOC_BYTES // 4:
                self._compact(live)
            if live.stored + size > MAX_DOC_BYTES:
                return False
        if live.stored + size - live.counted > OWNER_CHECK_BYTES:
            if self._owner_total(live.name) + size > MAX_OWNER_BYTES:
                return False
            live.counted = live.stored + size
        return True

    def _owner_total(self, name: str) -> int:
        """Stored bytes of everything that belongs to the owner of a document."""
        kind, _, rest = name.partition(":")
        with self._lock:
            owner = rest
            if kind == "room":
                row = self._con.execute(
                    "SELECT owner_id FROM rooms WHERE room_id = ?", (rest.partition(":")[0],)
                ).fetchone()
                owner = "" if row is None else str(row[0])
            if owner == ADMIN_ID:
                return 0
            (total,) = self._con.execute(
                "SELECT COALESCE(SUM(length(data)), 0) FROM doc_updates WHERE doc IN ("
                " SELECT 'workspace:' || ?1"
                " UNION ALL SELECT 'room:' || room_id FROM rooms WHERE owner_id = ?1"
                " UNION ALL SELECT 'room:' || room_id || ':comments' FROM rooms"
                " WHERE owner_id = ?1)",
                (owner,),
            ).fetchone()
        return int(total)

    def _release(self, live: LiveDoc) -> None:
        if not live.peers and self._docs.get(live.name) is live:
            del self._docs[live.name]

    def document(self, name: str) -> Doc[Any]:
        """The current document (loaded from the log when no one has it open)."""
        return self._load(name).doc

    def documents(self, prefix: str) -> list[str]:
        """Names of the stored documents that start with ``prefix``."""
        like = prefix.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        with self._lock:
            rows = self._con.execute(
                "SELECT DISTINCT doc FROM doc_updates WHERE doc LIKE ? ESCAPE '\\'", (like,)
            ).fetchall()
        return sorted(str(r[0]) for r in rows)

    def _commit(self, live: LiveDoc, update: bytes, origin: Peer | None) -> None:
        """Persists an update already applied to ``live.doc`` and sends it to everyone else."""
        with self._transaction() as con:
            con.execute(
                "INSERT INTO doc_updates (doc, ts, data) VALUES (?, ?, ?)",
                (live.name, self.clock(), update),
            )
        live.stored += len(update)
        message = sync_message(SYNC_UPDATE, update)
        for peer in live.peers:
            if peer is not origin:
                peer.send(message)
        principal = origin.principal if origin is not None else None
        for prefix, listener in list(self._listeners):
            if live.name.startswith(prefix):
                listener(live.name, live.doc, principal)

    def write(self, name: str, change: Callable[[Doc[Any]], None]) -> None:
        """Applies a server-side change to a document, persists it and broadcasts it."""
        live = self._load(name)
        before = live.doc.get_state()
        change(live.doc)
        update = live.doc.get_update(before)
        if update != Doc().get_update():
            self._commit(live, update, None)
        self._release(live)

    def on_update(self, prefix: str, listener: UpdateListener) -> Callable[[], None]:
        """Calls ``listener(name, doc, principal)`` after every committed update of the
        documents whose name starts with ``prefix`` (``principal`` is ``None`` for server
        writes)."""
        entry = (prefix, listener)
        self._listeners.append(entry)

        def remove() -> None:
            with contextlib.suppress(ValueError):
                self._listeners.remove(entry)

        return remove

    def _apply(self, live: LiveDoc, peer: Peer, update: bytes) -> None:
        if peer.readonly or peer.refused:
            return  # a viewer's edits never reach the room
        if not self._fits(live, len(update)):
            peer.refused = True
            reason = write_var_string("the document is full")
            peer.send(write_var_uint(MESSAGE_AUTH) + write_var_uint(0) + reason)
            return
        # What the update changed, as the document reports it. Comparing state vectors would miss
        # deletions: they add nothing to a state vector, so a drawing someone deleted would stay
        # on everyone else's chart and come back on the next load.
        changes: list[bytes] = []
        added: list[str] = []
        drawings = live.doc.get("drawings", type=Map)
        subscription = live.doc.observe(lambda event: changes.append(event.update))
        watch = drawings.observe(
            lambda event: added.extend(k for k, c in event.keys.items() if c["action"] == "add")
        )
        try:
            live.doc.apply_update(update)
        except Exception as error:  # yrs reports malformed updates with several error types
            raise CollabError(f"malformed update: {error}") from None
        else:
            surplus = len(drawings) - MAX_ROOM_DRAWINGS
            if surplus > 0 and added and live.name.startswith("room:"):
                # An update cannot be refused in part, so what is over the limit is deleted
                # again: the others get both at once, and the sender gets the deletion.
                taken = len(changes)
                with live.doc.transaction():
                    for key in added[-surplus:]:
                        del drawings[key]
                for deletion in changes[taken:]:
                    peer.send(sync_message(SYNC_UPDATE, deletion))
                changes = [merge_updates(*changes)]
        finally:
            live.doc.unobserve(subscription)
            drawings.unobserve(watch)
        for change in changes:
            self._commit(live, change, peer)

    def _awareness(self, live: LiveDoc, peer: Peer, update: bytes) -> None:
        stamped: dict[int, tuple[int, int, str]] = {}
        for client, clock, state in parse_awareness(update):
            current = live.awareness.get(client)
            if current is not None and current[2] is not peer:
                continue  # another connection's client id: never relay a takeover
            if current is None and client not in peer.client_ids and len(peer.client_ids) >= 8:
                continue
            if current is not None and clock < current[0]:
                continue
            if isinstance(state, dict):
                state["user"] = {
                    "id": peer.principal.user_id,
                    "name": peer.principal.name,
                    "role": peer.role,
                }
                text = json.dumps(state, separators=(",", ":"))
                if len(text) > MAX_PRESENCE_BYTES:
                    continue  # a pointer and a colour take a few hundred bytes
            else:
                text = "null"
            peer.client_ids.add(client)
            if text == "null":
                live.awareness.pop(client, None)
            else:
                live.awareness[client] = (clock, text, peer)
            stamped[client] = (client, clock, text)
        if stamped:
            message = awareness_message(list(stamped.values()))
            for other in live.peers:
                if other is not peer:
                    other.send(message)

    def _awareness_states(self, live: LiveDoc) -> bytes | None:
        entries = [(c, clock, text) for c, (clock, text, _) in live.awareness.items()]
        return awareness_message(entries) if entries else None

    def handle(self, live: LiveDoc, peer: Peer, message: bytes) -> None:
        """One message from a client."""
        reader = Reader(message)
        kind = reader.var_uint()
        if kind == MESSAGE_SYNC:
            step = reader.var_uint()
            payload = reader.var_bytes()
            if step == SYNC_STEP1:
                peer.send(sync_message(SYNC_STEP2, live.doc.get_update(payload)))
            elif step in (SYNC_STEP2, SYNC_UPDATE):
                self._apply(live, peer, payload)
            else:
                raise CollabError("unknown sync message")
        elif kind == MESSAGE_AWARENESS:
            self._awareness(live, peer, reader.var_bytes())
        elif kind == MESSAGE_QUERY_AWARENESS:
            states = self._awareness_states(live)
            if states is not None:
                peer.send(states)
        elif kind != MESSAGE_AUTH:
            raise CollabError("unknown message type")

    @contextmanager
    def _connection(self, principal: Principal) -> Iterator[bool]:
        """Counts a connection while it is open; ``False`` when the user has too many."""
        user = principal.user_id
        if self._connections[user] >= MAX_CONNECTIONS:
            yield False
            return
        self._connections[user] += 1
        try:
            yield True
        finally:
            self._connections[user] -= 1
            if not self._connections[user]:
                del self._connections[user]

    async def serve(self, socket: WebSocket, principal: Principal, name: str) -> None:
        """Runs one y-websocket connection to document ``name`` (the socket is accepted)."""
        access = self.access(principal, name)
        if access is None:
            await socket.close(code=4403)
            return
        with self._connection(principal) as counted:
            if counted:
                await self._serve(socket, principal, name, access)
            else:
                await socket.close(code=1013)  # try again later

    async def _serve(
        self, socket: WebSocket, principal: Principal, name: str, access: tuple[Role, bool]
    ) -> None:
        live = self._load(name)
        peer = Peer(principal=principal, role=access[0], readonly=access[1])
        live.peers.add(peer)
        peer.send(sync_message(SYNC_STEP1, live.doc.get_state()))
        states = self._awareness_states(live)
        if states is not None:
            peer.send(states)

        async def pump() -> None:
            while message := await peer.outbox.get():
                await socket.send_bytes(message)
            with contextlib.suppress(Exception):
                await socket.close(code=peer.close_code)

        sender = asyncio.create_task(pump())
        try:
            while not peer.closed:
                received = await socket.receive()
                if peer.closed or received["type"] == "websocket.disconnect":
                    break  # what arrives after a revocation is dropped
                data = received.get("bytes")
                if data is None:
                    continue
                if len(data) > MAX_MESSAGE_BYTES:
                    break
                try:
                    self.handle(live, peer, data)
                except CollabError:
                    break
        finally:
            live.peers.discard(peer)
            gone = [
                (client, clock + 1, "null")
                for client, (clock, _, owner) in list(live.awareness.items())
                if owner is peer
            ]
            for client, _, _ in gone:
                live.awareness.pop(client, None)
            if gone:
                message = awareness_message(gone)
                for other in live.peers:
                    other.send(message)
            peer.closed = True
            sender.cancel()
            await asyncio.gather(sender, return_exceptions=True)
            self._release(live)

    # -- comments ----------------------------------------------------------------------------------

    def _commenter(self, principal: Principal, room_id: str) -> None:
        role = self.role(principal, room_id) if _ROOM_ID.match(room_id) else None
        if role is None:
            raise UnknownRoomError(room_id)
        if role != "edit":
            raise ForbiddenError("viewers read comments; co-editors write them")

    def _comment(self, room_id: str, size: int, change: Callable[[Doc[Any]], None]) -> None:
        name = f"room:{room_id}:comments"
        live = self._load(name)
        if not self._fits(live, size):
            self._release(live)
            raise CollabError("the room's comments are full")
        self.write(name, change)

    @staticmethod
    def _text(text: str) -> str:
        text = text.strip()
        if not 1 <= len(text) <= MAX_COMMENT_CHARS:
            raise CollabError(f"a comment has 1 to {MAX_COMMENT_CHARS} characters")
        return text

    def add_thread(
        self,
        principal: Principal,
        room_id: str,
        *,
        price: float,
        ts: int,
        text: str,
        symbol: str | None,
        timeframe: str | None,
    ) -> dict[str, Any]:
        """A new comment thread anchored at ``(price, ts)`` (epoch ms)."""
        self._commenter(principal, room_id)
        text = self._text(text)
        thread_id = secrets.token_hex(6)
        now = self.clock()
        thread = {
            "id": thread_id,
            "price": price,
            "ts": ts,
            "symbol": symbol,
            "timeframe": timeframe,
            "author_id": principal.user_id,
            "author_name": principal.name,
            "created_at": now,
            "resolved": False,
        }
        message = {
            "id": secrets.token_hex(6),
            "author_id": principal.user_id,
            "author_name": principal.name,
            "text": text,
            "at": now,
        }

        def change(doc: Doc[Any]) -> None:
            threads = doc.get("threads", type=Map)
            threads[thread_id] = Map({**thread, "messages": Array([Map(message)])})

        self._comment(room_id, MAX_COMMENT_BYTES, change)
        return {**thread, "messages": [message]}

    def reply(
        self, principal: Principal, room_id: str, thread_id: str, text: str
    ) -> dict[str, Any]:
        self._commenter(principal, room_id)
        text = self._text(text)
        message = {
            "id": secrets.token_hex(6),
            "author_id": principal.user_id,
            "author_name": principal.name,
            "text": text,
            "at": self.clock(),
        }
        found = False

        def change(doc: Doc[Any]) -> None:
            nonlocal found
            threads = doc.get("threads", type=Map)
            if thread_id in threads:
                found = True
                threads[thread_id]["messages"].append(Map(message))

        self._comment(room_id, MAX_COMMENT_BYTES, change)
        if not found:
            raise KeyError(thread_id)
        return message

    def resolve_thread(
        self, principal: Principal, room_id: str, thread_id: str, resolved: bool
    ) -> None:
        self._commenter(principal, room_id)
        found = False

        def change(doc: Doc[Any]) -> None:
            nonlocal found
            threads = doc.get("threads", type=Map)
            if thread_id in threads:
                found = True
                threads[thread_id]["resolved"] = resolved

        self._comment(room_id, 100, change)
        if not found:
            raise KeyError(thread_id)

    def threads(self, principal: Principal, room_id: str) -> list[dict[str, Any]]:
        self.room(principal, room_id)
        doc = self.document(f"room:{room_id}:comments")
        threads = doc.get("threads", type=Map).to_py() or {}
        self._release(self._docs[f"room:{room_id}:comments"])
        return sorted(threads.values(), key=lambda t: (t["created_at"], t["id"]))

    # -- signaling ---------------------------------------------------------------------------------

    def _may_signal(self, principal: Principal, topic: str) -> bool:
        kind, _, room_id = topic.partition(":")
        if not _ROOM_ID.match(room_id):
            return False
        role = self.role(principal, room_id)
        if kind == "room":
            return role == "edit"
        if kind == "huddle":
            return role is not None
        return False

    async def signal(
        self, socket: WebSocket, principal: Principal, first: str | None = None
    ) -> None:
        """Runs one y-webrtc signaling connection (the socket is accepted, and ``first`` is a
        message already read from it)."""
        with self._connection(principal) as counted:
            if counted:
                await self._signal(socket, principal, first)
            else:
                await socket.close(code=1013)  # try again later

    async def _signal(self, socket: WebSocket, principal: Principal, first: str | None) -> None:
        peer = _SignalPeer(principal=principal, socket=socket)
        self._signal_peers.add(peer)
        subscribed: set[str] = set()

        async def pump() -> None:
            while message := await peer.outbox.get():
                await socket.send_text(message)
            with contextlib.suppress(Exception):
                await socket.close(code=4401)

        sender = asyncio.create_task(pump())
        try:
            while True:
                text = first
                first = None
                if text is None:
                    received = await socket.receive()
                    if peer.closed or received["type"] == "websocket.disconnect":
                        break
                    text = received.get("text")
                if text is None or len(text) > MAX_SIGNAL_BYTES:
                    continue
                try:
                    message = json.loads(text)
                except json.JSONDecodeError:
                    continue
                if not isinstance(message, dict):
                    continue
                kind = message.get("type")
                if kind == "ping":
                    peer.send({"type": "pong"})
                elif kind == "subscribe":
                    for topic in message.get("topics") or []:
                        if isinstance(topic, str) and self._may_signal(principal, topic):
                            self._topics.setdefault(topic, set()).add(peer)
                            subscribed.add(topic)
                        else:
                            peer.send({"type": "error", "topic": topic, "reason": "forbidden"})
                elif kind == "unsubscribe":
                    for topic in message.get("topics") or []:
                        if isinstance(topic, str):
                            self._topics.get(topic, set()).discard(peer)
                            subscribed.discard(topic)
                elif kind == "publish":
                    topic = message.get("topic")
                    receivers = self._topics.get(topic) if isinstance(topic, str) else None
                    if not receivers or peer not in receivers:
                        continue
                    message["sender"] = {"id": principal.user_id, "name": principal.name}
                    message["clients"] = len(receivers)
                    for receiver in list(receivers):
                        receiver.send(message)
        finally:
            self._signal_peers.discard(peer)
            for topic in subscribed:
                peers = self._topics.get(topic)
                if peers is not None:
                    peers.discard(peer)
                    if not peers:
                        del self._topics[topic]
            sender.cancel()
            await asyncio.gather(sender, return_exceptions=True)


@dataclass(eq=False)
class _SignalPeer:
    principal: Principal
    socket: WebSocket
    outbox: Outbox[str] = field(default_factory=lambda: Outbox(maxsize=1_024))
    closed: bool = False

    def stop(self) -> None:
        """Ends the connection; what is still queued for it is not sent."""
        self.closed = True
        self.outbox.clear()
        self.outbox.put_nowait("")  # wakes the sender

    def send(self, message: dict[str, Any]) -> None:
        if self.closed:
            return
        text = json.dumps(message, separators=(",", ":"))
        while not self.outbox.takes(text, MAX_WAITING_SIGNAL_BYTES):
            self.outbox.get_nowait()
        self.outbox.put_nowait(text)
