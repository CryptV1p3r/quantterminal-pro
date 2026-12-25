/**
 * The offline workspace: one Yjs document per user of an OMS (`workspaceKey.ts`), kept in
 * IndexedDB, that holds what the workstation must not lose with the network off and must merge
 * when it comes back:
 *
 * * `drawings`: every drawing outside multiplayer rooms (flat map keyed by drawing id, with the
 *   pane and instrument), so drawings survive reloads and merge across devices;
 * * `alerts`: the browser's screener alerts (definitions only), merged the same way;
 * * `layouts`: named chart layouts;
 * * `templates`: looks of the charts saved under a name;
 * * `scripts`: the user's own indicators (their code);
 * * `orders`: paper brackets queued while offline (id → `POST /v1/brackets` body plus
 *   `queued_at`), and `results`, written by the OMS once it has placed (or refused, or expired)
 *   each one.
 *
 * Signed in, the document syncs with that OMS's `workspace:<user id>` over y-websocket, dropped
 * and resumed by the browser's offline and online events; on reconnect the CRDT merges both sides and the
 * server's reconciler places the queued orders on **simulated venues only**, each exactly once
 * (its bracket id is `ws-<order id>`).
 */

import { IndexeddbPersistence } from 'y-indexeddb';
import { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';

import { onRefused } from '../collab/refused.ts';
import { omsSocketBase, socketProtocols } from '../oms/socket.ts';
import type { OmsConnection } from '../screener/omsAlerts.ts';
import { databaseOf, legacyDatabase, legacyDone } from './workspaceKey.ts';

/** The body of a paper bracket, as `POST /v1/brackets` takes it. */
export interface PaperBracket {
  account_id: string;
  venue: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  entry_type: 'MARKET' | 'LIMIT';
  entry_price: number;
  qty: number;
  take_profit_legs: { target_price: number; qty_fraction: number }[];
  stop_loss_leg: { stop_price: number };
}

export interface OrderResult {
  status: 'placed' | 'refused' | 'expired';
  order_id: string | null;
  reason: string | null;
  ts: number;
}

export interface QueuedOrder {
  id: string;
  order: PaperBracket;
  queuedAt: number;
  result: OrderResult | null;
}

/** `full`: the server no longer takes changes of this workspace. */
export type SyncState = 'local' | 'connecting' | 'synced' | 'offline' | 'full';

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

function resultOf(value: unknown): OrderResult | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v.status !== 'placed' && v.status !== 'refused' && v.status !== 'expired') return null;
  return {
    status: v.status,
    order_id: typeof v.order_id === 'string' ? v.order_id : null,
    reason: typeof v.reason === 'string' ? v.reason : null,
    ts: finite(v.ts) ? v.ts : 0,
  };
}

export class OfflineWorkspace {
  readonly key: string;
  readonly doc = new Y.Doc();
  readonly drawings: Y.Map<unknown>;
  readonly alerts: Y.Map<unknown>;
  readonly layouts: Y.Map<unknown>;
  readonly templates: Y.Map<unknown>;
  readonly scripts: Y.Map<unknown>;
  private readonly orderMap: Y.Map<unknown>;
  private readonly resultMap: Y.Map<unknown>;
  private readonly persistence: IndexeddbPersistence;
  /** Resolves once the document holds what IndexedDB kept. */
  readonly loaded: Promise<void>;
  private socket: WebsocketProvider | null = null;
  private unwatchNetwork: () => void = () => undefined;
  private readonly listeners = new Set<() => void>();
  private state: SyncState = 'local';
  private destroyed = false;

  constructor(key: string) {
    this.key = key;
    this.drawings = this.doc.getMap('drawings');
    this.alerts = this.doc.getMap('alerts');
    this.layouts = this.doc.getMap('layouts');
    this.templates = this.doc.getMap('templates');
    this.scripts = this.doc.getMap('scripts');
    this.orderMap = this.doc.getMap('orders');
    this.resultMap = this.doc.getMap('results');
    this.persistence = new IndexeddbPersistence(databaseOf(key), this.doc);
    this.loaded = this.persistence.whenSynced.then(() => this.takeOver().catch(() => undefined));
    this.orderMap.observe(() => this.emit());
    this.resultMap.observe(() => this.emit());
  }

  /** Moves in what an older version kept in a database named by the user id alone. */
  private async takeOver(): Promise<void> {
    const name = legacyDatabase(this.key);
    if (name === null || this.destroyed) return;
    const doc = new Y.Doc();
    const old = new IndexeddbPersistence(name, doc);
    await old.whenSynced;
    if (this.destroyed) return doc.destroy();
    Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(doc));
    legacyDone();
    // Not awaited: it waits for every other tab that still has the old database open.
    void old.clearData();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    if (this.destroyed) return;
    for (const listener of this.listeners) listener();
  }

  getState(): SyncState {
    return this.state;
  }

  private setState(state: SyncState): void {
    if (state === this.state) return;
    this.state = state;
    this.emit();
  }

  /**
   * Syncs with the OMS. The browser's offline and online events drop and resume the socket at
   * once (a dead connection otherwise goes unnoticed until y-websocket's 30 s message timeout);
   * meanwhile y-websocket keeps reconnecting after server-side drops.
   */
  connect(conn: OmsConnection, userId: string): void {
    this.disconnect();
    const online = typeof navigator === 'undefined' || navigator.onLine;
    const socket = new WebsocketProvider(omsSocketBase(conn, '/v1/collab'), `workspace:${userId}`, this.doc, {
      protocols: socketProtocols(conn),
      disableBc: true,
      connect: online,
    });
    socket.awareness.setLocalState(null);
    socket.on('status', ({ status }) => {
      if (status === 'connecting') this.setState('connecting');
      else if (status === 'disconnected') this.setState('offline');
    });
    socket.on('sync', (synced) => this.setState(synced ? 'synced' : 'connecting'));
    onRefused(socket, () => this.setState('full'));
    const goOffline = () => {
      socket.disconnect();
      this.setState('offline');
    };
    const goOnline = () => socket.connect();
    window.addEventListener('offline', goOffline);
    window.addEventListener('online', goOnline);
    this.unwatchNetwork = () => {
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('online', goOnline);
    };
    this.socket = socket;
    this.setState(online ? 'connecting' : 'offline');
  }

  disconnect(): void {
    this.unwatchNetwork();
    this.unwatchNetwork = () => undefined;
    this.socket?.destroy();
    this.socket = null;
    this.setState('local');
  }

  /** Forgets drawings that have moved to another workspace. */
  removeDrawings(ids: readonly string[]): void {
    this.doc.transact(() => {
      for (const id of ids) this.drawings.delete(id);
    });
  }

  /** Queues a paper bracket; the OMS places it when the document reaches it. */
  queueOrder(order: PaperBracket): string {
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 24);
    this.orderMap.set(id, { ...order, queued_at: Date.now() });
    return id;
  }

  /** Queued orders, newest first, each with the server's result once there is one. */
  orders(): QueuedOrder[] {
    const out: QueuedOrder[] = [];
    for (const [id, value] of this.orderMap.entries()) {
      if (typeof value !== 'object' || value === null) continue;
      const { queued_at: queuedAt, ...order } = value as PaperBracket & { queued_at?: unknown };
      out.push({ id, order: order as PaperBracket, queuedAt: finite(queuedAt) ? queuedAt : 0, result: resultOf(this.resultMap.get(id)) });
    }
    return out.sort((a, b) => b.queuedAt - a.queuedAt || a.id.localeCompare(b.id));
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.listeners.clear();
    this.unwatchNetwork();
    this.socket?.destroy();
    void this.persistence.destroy();
    this.doc.destroy();
  }
}
