/**
 * A joined multiplayer chart room: its Yjs document over the OMS's y-websocket endpoint (and,
 * for co-editors, directly between browsers over WebRTC), its presence (cursors and shared
 * crosshairs) and its comment threads.
 *
 * * `room:<id>` holds `meta` (the room's instrument and timeframe) and `drawings` (a flat map
 *   keyed by drawing id, see {@link DrawingSync}). The server drops updates from viewers.
 * * `room:<id>:comments` is written by the server only (threads go through REST so their author
 *   is the caller's token, never a claim); the browser just follows it. Its `access` map says who
 *   lost the room, which ends the direct links of this browser ({@link DirectLinks}).
 * * Presence rides on the WebSocket's awareness channel, where the server stamps each state
 *   with the sender's identity and role. WebRTC peers get an awareness instance of their own
 *   that is never displayed, so nobody can appear under another name through a direct link.
 */

import { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';

import { omsSocketBase, socketProtocols } from '../oms/socket.ts';
import type { OmsConnection } from '../screener/omsAlerts.ts';
import { watchAccess, type AccessChange } from './access.ts';
import type { CommentThread, Me, Role, Room } from './api.ts';
import { DirectLinks } from './direct.ts';
import { onRefused } from './refused.ts';

/** Where a user's pointer is on a chart. */
export interface Cursor {
  /** `symbol@venue`. */
  instrument: string;
  /** Epoch ms. */
  time: number;
  price: number;
}

/** A member present in the room. */
export interface Presence {
  clientId: number;
  userId: string;
  name: string;
  role: Role;
  color: string;
  cursor: Cursor | null;
  self: boolean;
}

export type SocketStatus = 'connecting' | 'connected' | 'disconnected';

export interface RoomStatus {
  socket: SocketStatus;
  /** The first full exchange with the server is done. */
  synced: boolean;
  /** Browsers linked directly over WebRTC. */
  directPeers: number;
  /** The room is full: the server no longer takes this browser's changes. */
  full: boolean;
}

const PALETTE = ['#f5a623', '#4fc3f7', '#ba68c8', '#81c784', '#e57373', '#ffd54f', '#4db6ac', '#f06292'];

/** A stable color per user. */
export function colorOf(userId: string): string {
  let h = 0;
  for (let i = 0; i < userId.length; i += 1) h = (h * 31 + userId.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length] ?? '#4fc3f7';
}

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

function cursorOf(value: unknown): Cursor | null {
  if (typeof value !== 'object' || value === null) return null;
  const { instrument, time, price } = value as Record<string, unknown>;
  return typeof instrument === 'string' && finite(time) && finite(price) ? { instrument, time, price } : null;
}

function threadsOf(map: Y.Map<unknown>): CommentThread[] {
  const out: CommentThread[] = [];
  for (const value of Object.values(map.toJSON() as Record<string, unknown>)) {
    const t = value as Partial<CommentThread>;
    if (typeof t.id !== 'string' || !finite(t.price) || !finite(t.ts) || !Array.isArray(t.messages)) continue;
    out.push(t as CommentThread);
  }
  return out.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
}

export class RoomSession {
  readonly room: Room;
  readonly me: Me;
  readonly doc = new Y.Doc();
  readonly drawings: Y.Map<unknown>;
  readonly meta: Y.Map<unknown>;
  private readonly commentsDoc = new Y.Doc();
  private readonly socket: WebsocketProvider;
  private readonly commentSocket: WebsocketProvider;
  private readonly direct: DirectLinks | null;
  private readonly access: ReturnType<typeof watchAccess>;
  private readonly listeners = new Set<() => void>();
  private readonly accessListeners = new Set<(change: AccessChange) => void>();
  private status: RoomStatus = { socket: 'connecting', synced: false, directPeers: 0, full: false };
  private presence: Presence[] = [];
  private threadList: CommentThread[] = [];
  private destroyed = false;

  constructor(conn: OmsConnection, room: Room, me: Me, options: { iceServers?: RTCIceServer[] } = {}) {
    this.room = room;
    this.me = me;
    this.drawings = this.doc.getMap('drawings');
    this.meta = this.doc.getMap('meta');
    const base = omsSocketBase(conn, '/v1/collab');
    const protocols = socketProtocols(conn);
    // No BroadcastChannel: another tab of this origin is not a member of the room.
    this.socket = new WebsocketProvider(base, room.doc, this.doc, { protocols, disableBc: true });
    this.socket.awareness.setLocalState({ cursor: null, color: colorOf(me.user_id) });
    this.commentSocket = new WebsocketProvider(base, room.comments_doc, this.commentsDoc, { protocols, disableBc: true });
    this.commentSocket.awareness.setLocalState(null);
    // Only co-editors may link directly: a WebRTC peer writes to the document past the server's role check.
    this.direct = room.role === 'edit' ? new DirectLinks(conn, room.doc, this.doc, (directPeers) => this.update({ directPeers }), options.iceServers) : null;
    this.access = watchAccess(this.commentsDoc.getMap('access'), (changes) => this.accessChanged(changes));
    // Direct links wait until this browser can hear who loses the room.
    this.commentSocket.once('sync', () => {
      if (this.destroyed) return;
      this.access.start();
      this.direct?.open();
    });

    // A new connection starts anew: someone may have made room.
    this.socket.on('status', ({ status }) => this.update(status === 'connected' ? { socket: status, full: false } : { socket: status }));
    onRefused(this.socket, () => this.update({ full: true }));
    this.socket.on('sync', (synced) => this.update({ synced }));
    this.socket.awareness.on('change', () => this.refreshPresence());
    const threads = this.commentsDoc.getMap('threads');
    threads.observeDeep(() => {
      this.threadList = threadsOf(threads);
      this.emit();
    });
  }

  get role(): Role {
    return this.room.role;
  }

  /** Subscribes to presence, status and comment changes. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Hears whose access to the room changed (this user's own too). */
  onAccess(listener: (change: AccessChange) => void): () => void {
    this.accessListeners.add(listener);
    return () => {
      this.accessListeners.delete(listener);
    };
  }

  private accessChanged(changes: readonly AccessChange[]): void {
    if (this.destroyed) return;
    // The links do not say whose they are: all of them end, and those who may still signal find each other again.
    if (changes.some((c) => c.ended || c.role !== 'edit')) {
      if (changes.some((c) => c.userId === this.me.user_id && c.role !== 'edit')) this.direct?.close();
      else this.direct?.open();
    }
    for (const change of changes) for (const listener of this.accessListeners) listener(change);
  }

  private emit(): void {
    if (this.destroyed) return;
    for (const listener of this.listeners) listener();
  }

  private update(change: Partial<RoomStatus>): void {
    this.status = { ...this.status, ...change };
    this.emit();
  }

  private refreshPresence(): void {
    const awareness = this.socket.awareness;
    const list: Presence[] = [];
    for (const [clientId, state] of awareness.getStates()) {
      if (state === null || typeof state !== 'object') continue;
      const self = clientId === awareness.clientID;
      const user = (state as { user?: { id?: unknown; name?: unknown; role?: unknown } }).user;
      // Others count only with the identity the server stamped on their state.
      if (!self && (typeof user?.id !== 'string' || typeof user.name !== 'string')) continue;
      const userId = self ? this.me.user_id : (user?.id as string);
      list.push({
        clientId,
        userId,
        name: self ? this.me.name : (user?.name as string),
        role: self ? this.room.role : user?.role === 'edit' ? 'edit' : 'view',
        color: colorOf(userId),
        cursor: cursorOf((state as { cursor?: unknown }).cursor),
        self,
      });
    }
    list.sort((a, b) => Number(b.self) - Number(a.self) || a.name.localeCompare(b.name) || a.clientId - b.clientId);
    this.presence = list;
    this.emit();
  }

  getStatus(): RoomStatus {
    return this.status;
  }

  getPresence(): readonly Presence[] {
    return this.presence;
  }

  getThreads(): readonly CommentThread[] {
    return this.threadList;
  }

  /** Shares (or hides, with `null`) this user's pointer. */
  setCursor(cursor: Cursor | null): void {
    const current = this.socket.awareness.getLocalState();
    if (current === null) return;
    const before = cursorOf(current.cursor);
    if (before === cursor || (before !== null && cursor !== null && before.time === cursor.time && before.price === cursor.price && before.instrument === cursor.instrument)) return;
    this.socket.awareness.setLocalStateField('cursor', cursor);
  }

  /** The chart the room looks at. */
  getChart(): { instrument: string | null; timeframe: string | null } {
    const instrument = this.meta.get('instrument');
    const timeframe = this.meta.get('timeframe');
    return { instrument: typeof instrument === 'string' ? instrument : null, timeframe: typeof timeframe === 'string' ? timeframe : null };
  }

  /** Points the room at a chart (co-editors only; the server drops a viewer's write anyway). */
  setChart(instrument: string, timeframe: string | null): void {
    if (this.room.role !== 'edit') return;
    const current = this.getChart();
    if (current.instrument === instrument && current.timeframe === timeframe) return;
    this.doc.transact(() => {
      this.meta.set('instrument', instrument);
      this.meta.set('timeframe', timeframe);
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.listeners.clear();
    this.accessListeners.clear();
    this.access.stop();
    this.socket.awareness.setLocalState(null);
    this.direct?.close();
    this.socket.destroy();
    this.commentSocket.destroy();
    this.doc.destroy();
    this.commentsDoc.destroy();
  }
}
