/**
 * Multiplayer state for the workstation: the OMS user, the rooms, and the joined room bound to
 * one chart pane (the room pane). While joined:
 *
 * * the room pane follows the room's instrument and timeframe, and a co-editor's changes to it
 *   move the room;
 * * drawings made on the room pane by a co-editor carry `room` and live in the room's document
 *   (co-drawing); a viewer's drawing tools are off on that pane;
 * * the pointer over the room pane is shared, and other members' pointers and the comment pins
 *   are drawn on every pane showing the room's instrument;
 * * a click in pick mode anchors a new comment thread at an exact price and bar time.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { Anchor, Drawing } from '../drawings/model.ts';
import { OmsError, type OmsConnection } from '../screener/omsAlerts.ts';
import type { PaneState, WorkspaceAction } from '../workspace/state.ts';
import type { SyncHub } from '../workspace/sync.ts';
import {
  addThread,
  createRoom,
  listRooms,
  removeMember,
  replyToThread,
  resolveThread,
  setMember,
  type CommentThread,
  type Me,
  type Role,
  type Room,
} from './api.ts';
import { DrawingSync, extrasOf, MAX_ROOM_DRAWINGS } from './drawingSync.ts';
import { Huddle } from './huddle.ts';
import { EMPTY_COLLAB_SCENE, type CollabScene } from './primitive.ts';
import { RoomSession, type Presence, type RoomStatus } from './room.ts';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface CollabArgs {
  oms: OmsConnection;
  /** The user the shared OMS session signed in as (`null` signed out: rooms are left and cleared). */
  me: Me | null;
  hub: SyncHub;
  drawings: readonly Drawing[];
  panes: readonly PaneState[];
  dispatch: (action: WorkspaceAction) => void;
  /** Timeframes the local data has for an instrument (the room pane can only show those). */
  timeframes: (instrument: string) => readonly string[];
}

export interface Collab {
  me: Me | null;
  rooms: readonly Room[];
  error: string | null;
  busy: boolean;
  session: RoomSession | null;
  room: Room | null;
  role: Role | null;
  roomPaneId: string | null;
  status: RoomStatus | null;
  /** Drawings of the room that this page does not take, because the room has too many. */
  leftOut: number;
  presence: readonly Presence[];
  threads: readonly CommentThread[];
  selectedThread: string | null;
  pickMode: boolean;
  pendingPin: Anchor | null;
  huddle: Huddle | null;
  refresh(): Promise<void>;
  create(name: string): Promise<void>;
  join(room: Room, paneId: string): void;
  leave(): void;
  invite(userId: string, role: Role): Promise<void>;
  remove(userId: string): Promise<void>;
  setPickMode(on: boolean): void;
  pick(anchor: Anchor): void;
  cancelPin(): void;
  comment(text: string): Promise<void>;
  reply(threadId: string, text: string): Promise<void>;
  resolve(threadId: string, resolved: boolean): Promise<void>;
  selectThread(id: string | null): void;
  /** What a pane shows of the room (cursors and pins on the room's instrument). */
  sceneFor(pane: PaneState): CollabScene;
  /** Whether drawing tools are off on this pane (a viewer's room pane). */
  readOnly(paneId: string): boolean;
  /** Whether this user may change or delete the drawing. */
  canEdit(drawing: Drawing): boolean;
  /** The `room` a new drawing on this pane carries, if any. */
  roomFor(paneId: string): string | undefined;
  startHuddle(): void;
  stopHuddle(): void;
}

export function useCollab({ oms, me, hub, drawings, panes, dispatch, timeframes }: CollabArgs): Collab {
  const [rooms, setRooms] = useState<readonly Room[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [session, setSession] = useState<RoomSession | null>(null);
  const [roomPaneId, setRoomPaneId] = useState<string | null>(null);
  const [, setVersion] = useState(0);
  const [selectedThread, setSelectedThread] = useState<string | null>(null);
  const [pickMode, setPickMode] = useState(false);
  const [pendingPin, setPendingPin] = useState<Anchor | null>(null);
  const [huddle, setHuddle] = useState<Huddle | null>(null);
  const [leftOut, setLeftOut] = useState(0);
  const sync = useRef<DrawingSync | null>(null);
  const live = useRef({ panes, timeframes, roomPaneId });
  live.current = { panes, timeframes, roomPaneId };

  const run = useCallback(async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }, []);

  const refresh = useCallback(() => run(async () => setRooms(await listRooms(oms))), [run, oms]);

  /** Ids of each room's drawings in the local state, to drop them on leaving. */
  const roomDrawingIds = useRef(new Map<string, string[]>());
  useEffect(() => {
    const byRoom = new Map<string, string[]>();
    for (const d of drawings) if (d.room !== undefined) byRoom.set(d.room, [...(byRoom.get(d.room) ?? []), d.id]);
    roomDrawingIds.current = byRoom;
  }, [drawings]);

  // The joined session also lives in a ref: leaving tears it down at once (never inside a state
  // updater, which React may run later, after `join` has already installed the next session).
  const current = useRef<RoomSession | null>(null);
  const huddleRef = useRef<Huddle | null>(null);
  huddleRef.current = huddle;

  const leave = useCallback(() => {
    const left = current.current;
    if (left !== null) {
      current.current = null;
      sync.current?.destroy();
      sync.current = null;
      left.destroy();
      // The room's drawings stay in its document; they leave this workspace with the room.
      const ids = roomDrawingIds.current.get(left.room.room_id) ?? [];
      if (ids.length > 0) dispatch({ type: 'merge-drawings', upsert: [], remove: ids });
    }
    setSession(null);
    setLeftOut(0);
    huddleRef.current?.leave();
    huddleRef.current = null;
    setHuddle(null);
    setRoomPaneId(null);
    setPickMode(false);
    setPendingPin(null);
    setSelectedThread(null);
  }, [dispatch]);

  // Rooms follow the shared OMS sign-in: listed once signed in, left and cleared on sign-out.
  const userId = me?.user_id ?? null;
  useEffect(() => {
    if (userId === null) {
      leave();
      setRooms([]);
      setError(null);
      return;
    }
    void refresh();
  }, [userId, oms.url, oms.token]);

  const join = useCallback(
    (room: Room, paneId: string) => {
      if (me === null) return;
      leave();
      const next = new RoomSession(oms, room, me);
      const roomId = room.room_id;
      sync.current = new DrawingSync(next.drawings, {
        select: (d) => d.room === roomId,
        materialize: (s) => ({
          id: s.id,
          kind: s.kind,
          anchors: s.anchors,
          instrument: s.chart,
          paneId: live.current.roomPaneId ?? paneId,
          room: roomId,
          ...extrasOf(s),
        }),
        apply: (change) => dispatch({ type: 'merge-drawings', upsert: change.upsert, remove: change.remove }),
        writable: () => next.role === 'edit',
        keepPane: false,
        limit: MAX_ROOM_DRAWINGS,
        onSkipped: setLeftOut,
      });
      // The room pane follows the room's chart.
      const follow = () => {
        const chart = next.getChart();
        const index = live.current.panes.findIndex((p) => p.id === paneId);
        if (chart.instrument === null || index < 0) return;
        const pane = live.current.panes[index];
        const known = live.current.timeframes(chart.instrument);
        if (known.length === 0) return;
        if (pane?.instrument !== chart.instrument) dispatch({ type: 'series', pane: index, instrument: chart.instrument });
        if (chart.timeframe !== null && known.includes(chart.timeframe) && pane?.timeframe !== chart.timeframe) {
          dispatch({ type: 'series', pane: index, timeframe: chart.timeframe });
        }
      };
      next.meta.observe(follow);
      next.onAccess((change) => {
        // The server cannot end the voice link between two browsers: this one hangs up on whoever lost the room.
        if (change.ended) huddleRef.current?.dropUser(change.userId);
        if (change.userId === me.user_id) void refresh();
      });
      let pulled = false;
      next.onChange(() => {
        if (!pulled && next.getStatus().synced) {
          pulled = true;
          sync.current?.pull();
          const pane = live.current.panes.find((p) => p.id === paneId);
          if (next.getChart().instrument === null && pane?.instrument != null) next.setChart(pane.instrument, pane.timeframe);
          else follow();
        }
        setVersion((v) => v + 1);
      });
      setRoomPaneId(paneId);
      current.current = next;
      setSession(next);
    },
    [me, oms, leave, dispatch, refresh],
  );

  useEffect(() => () => session?.destroy(), [session]);

  // While joined, the room list is refreshed: a member whose role changed rejoins with it.
  useEffect(() => {
    if (session === null) return undefined;
    const timer = window.setInterval(() => {
      listRooms(oms)
        .then(setRooms)
        .catch((e: unknown) => {
          // A refused token ends the room here too, with the direct links; without an answer it goes on.
          if (e instanceof OmsError && e.status === 401) leave();
        });
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [session, oms, leave]);
  useEffect(() => {
    if (session === null || roomPaneId === null) return;
    const listed = rooms.find((r) => r.room_id === session.room.room_id);
    if (listed === undefined) leave();
    else if (listed.role !== session.role) join(listed, roomPaneId);
  }, [rooms, session, roomPaneId, join, leave]);
  useEffect(() => sync.current?.push(drawings), [drawings, session]);

  // A co-editor's room pane moves the room.
  const roomPane = panes.find((p) => p.id === roomPaneId);
  useEffect(() => {
    if (session === null || roomPane?.instrument == null || !session.getStatus().synced) return;
    session.setChart(roomPane.instrument, roomPane.timeframe);
  }, [session, roomPane?.instrument, roomPane?.timeframe]);

  // Share the pointer over the room pane, at most once per frame.
  useEffect(() => {
    if (session === null || roomPaneId === null) return undefined;
    let frame = 0;
    let latest: Parameters<RoomSession['setCursor']>[0] = null;
    const off = hub.tap((event) => {
      if (event.source !== roomPaneId) return;
      latest = event.time === null || event.price === null || event.instrument === null ? null : { instrument: event.instrument, time: Math.round(event.time), price: event.price };
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        session.setCursor(latest);
      });
    });
    return () => {
      off();
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [hub, session, roomPaneId]);

  const presence = session?.getPresence() ?? [];
  const threads = session?.getThreads() ?? [];
  const room = session === null ? null : (rooms.find((r) => r.room_id === session.room.room_id) ?? session.room);

  const scenes = useMemo(() => {
    const byInstrument = new Map<string, CollabScene>();
    const instruments = new Set<string>();
    for (const p of presence) if (!p.self && p.cursor !== null) instruments.add(p.cursor.instrument);
    for (const t of threads) if (t.symbol !== null) instruments.add(t.symbol);
    for (const instrument of instruments) {
      byInstrument.set(instrument, {
        cursors: presence
          .filter((p) => !p.self && p.cursor?.instrument === instrument)
          .map((p) => ({ id: String(p.clientId), name: p.name, color: p.color, time: p.cursor?.time ?? 0, price: p.cursor?.price ?? 0 })),
        pins: threads
          .map((t, i) => ({ t, label: String(i + 1) }))
          .filter(({ t }) => t.symbol === instrument)
          .map(({ t, label }) => ({ id: t.id, time: t.ts, price: t.price, label, resolved: t.resolved, selected: t.id === selectedThread })),
      });
    }
    return byInstrument;
  }, [presence, threads, selectedThread]);

  const roomOf = useCallback(
    async (work: (roomId: string) => Promise<Room | void>) => {
      if (session === null) return;
      await run(async () => {
        const updated = await work(session.room.room_id);
        if (updated !== undefined) setRooms((list) => list.map((r) => (r.room_id === updated.room_id ? updated : r)));
      });
    },
    [session, run],
  );

  return {
    me,
    rooms,
    error,
    busy,
    session,
    room,
    role: session?.role ?? null,
    roomPaneId,
    status: session?.getStatus() ?? null,
    leftOut,
    presence,
    threads,
    selectedThread,
    pickMode,
    pendingPin,
    huddle,
    refresh,
    create: (name) =>
      run(async () => {
        const created = await createRoom(oms, name);
        setRooms((list) => [created, ...list.filter((r) => r.room_id !== created.room_id)]);
      }),
    join,
    leave,
    invite: (userId, role) => roomOf((roomId) => setMember(oms, roomId, userId, role)),
    remove: (userId) => roomOf((roomId) => removeMember(oms, roomId, userId)),
    setPickMode: (on) => {
      setPickMode(on);
      if (on) setPendingPin(null);
    },
    pick: (anchor) => {
      setPendingPin({ time: Math.round(anchor.time), price: anchor.price });
      setPickMode(false);
    },
    cancelPin: () => setPendingPin(null),
    comment: async (text) => {
      const pin = pendingPin;
      const pane = roomPane;
      if (pin === null || pane?.instrument == null) return;
      await roomOf(async (roomId) => {
        const thread = await addThread(oms, roomId, { price: pin.price, ts: pin.time, text, symbol: pane.instrument, timeframe: pane.timeframe });
        setPendingPin(null);
        setSelectedThread(thread.id);
      });
    },
    reply: (threadId, text) => roomOf(async (roomId) => void (await replyToThread(oms, roomId, threadId, text))),
    resolve: (threadId, resolved) => roomOf((roomId) => resolveThread(oms, roomId, threadId, resolved)),
    selectThread: setSelectedThread,
    sceneFor: (pane) => (pane.instrument === null ? EMPTY_COLLAB_SCENE : (scenes.get(pane.instrument) ?? EMPTY_COLLAB_SCENE)),
    readOnly: (paneId) => session !== null && session.role === 'view' && paneId === roomPaneId,
    canEdit: (drawing) => drawing.room === undefined || (session !== null && session.room.room_id === drawing.room && session.role === 'edit'),
    roomFor: (paneId) => (session !== null && session.role === 'edit' && paneId === roomPaneId ? session.room.room_id : undefined),
    startHuddle: () => {
      if (session === null) return;
      const h = huddle ?? new Huddle(oms, session.room.room_id);
      if (huddle === null) {
        h.onChange(() => setVersion((v) => v + 1));
        setHuddle(h);
      }
      void h.join();
    },
    stopHuddle: () => {
      huddle?.leave();
      huddleRef.current = null;
      setHuddle(null);
    },
  };
}
