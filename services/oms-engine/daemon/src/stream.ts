/**
 * The dYdX indexer websocket: subscriptions that survive reconnects.
 *
 * Subscriptions are remembered and sent again after every reconnect; the gateway is told about
 * each reconnect so it can look its working orders up (messages sent while the socket was down
 * are not replayed by the indexer). A socket that is silent for `staleMs` (no message and no
 * ping) is treated as dead.
 */
import WebSocket from 'ws';

import { describe } from './errors.ts';
import { type StreamMessage, parseStreamMessage } from './indexer.ts';

export interface StreamOptions {
  url: string;
  /** Delays before reconnect attempts; the last one repeats. */
  backoffMs?: readonly number[];
  staleMs?: number;
  log?: (message: string) => void;
}

interface Subscription {
  channel: string;
  id: string | undefined;
  batched: boolean;
}

const DEFAULT_BACKOFF_MS = [250, 500, 1_000, 2_000, 5_000, 10_000] as const;

export class IndexerStream {
  readonly #url: string;
  readonly #backoffMs: readonly number[];
  readonly #staleMs: number;
  readonly #log: (message: string) => void;
  readonly #onMessage: (message: StreamMessage) => void;
  readonly #onReconnect: () => void;
  readonly #subscriptions = new Map<string, Subscription>();
  #socket: WebSocket | undefined;
  #running = false;
  #attempt = 0;
  #everConnected = false;
  #retry: NodeJS.Timeout | undefined;
  #watchdog: NodeJS.Timeout | undefined;
  #lastActivity = 0;
  #closed: Promise<void> = Promise.resolve();
  /** Times the socket opened (tests watch reconnects with it). */
  connections = 0;

  constructor(
    options: StreamOptions,
    onMessage: (message: StreamMessage) => void,
    onReconnect: () => void,
  ) {
    this.#url = options.url;
    this.#backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.#staleMs = options.staleMs ?? 60_000;
    this.#log = options.log ?? (() => undefined);
    this.#onMessage = onMessage;
    this.#onReconnect = onReconnect;
  }

  get connected(): boolean {
    return this.#socket?.readyState === WebSocket.OPEN;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#connect();
    this.#watchdog = setInterval(() => this.#checkStale(), Math.max(50, Math.floor(this.#staleMs / 4)));
    this.#watchdog.unref();
  }

  async stop(): Promise<void> {
    this.#running = false;
    clearTimeout(this.#retry);
    clearInterval(this.#watchdog);
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket !== undefined && socket.readyState !== WebSocket.CLOSED) {
      socket.terminate();
    }
    await this.#closed;
  }

  subscribe(channel: string, id?: string, batched = false): void {
    const key = `${channel}|${id ?? ''}`;
    if (this.#subscriptions.has(key)) return;
    const subscription = { channel, id, batched };
    this.#subscriptions.set(key, subscription);
    if (this.connected) this.#send(subscription, 'subscribe');
  }

  unsubscribe(channel: string, id?: string): void {
    const key = `${channel}|${id ?? ''}`;
    const subscription = this.#subscriptions.get(key);
    if (subscription === undefined) return;
    this.#subscriptions.delete(key);
    if (this.connected) this.#send(subscription, 'unsubscribe');
  }

  /** Drops the connection as if the network had failed (it reconnects). */
  drop(): void {
    this.#socket?.terminate();
  }

  #send(subscription: Subscription, type: 'subscribe' | 'unsubscribe'): void {
    const message: Record<string, unknown> = { type, channel: subscription.channel };
    if (subscription.id !== undefined) message['id'] = subscription.id;
    if (type === 'subscribe' && subscription.batched) message['batched'] = true;
    this.#socket?.send(JSON.stringify(message));
  }

  #connect(): void {
    if (!this.#running) return;
    const socket = new WebSocket(this.#url, { handshakeTimeout: 10_000, maxPayload: 16 * 1024 * 1024 });
    this.#socket = socket;
    let resolveClosed: () => void = () => undefined;
    this.#closed = new Promise((resolve) => {
      resolveClosed = resolve;
    });
    socket.on('open', () => {
      this.#attempt = 0;
      this.#lastActivity = Date.now();
      this.connections += 1;
      for (const subscription of this.#subscriptions.values()) this.#send(subscription, 'subscribe');
      if (this.#everConnected) this.#onReconnect();
      this.#everConnected = true;
    });
    socket.on('ping', () => {
      this.#lastActivity = Date.now();
    });
    socket.on('message', (data: WebSocket.RawData) => {
      this.#lastActivity = Date.now();
      let message: StreamMessage;
      try {
        message = parseStreamMessage(data.toString());
      } catch (error) {
        this.#log(`indexer sent an unreadable message: ${describe(error)}`);
        return;
      }
      if (message.type === 'error') {
        this.#log(`indexer error: ${message.message ?? 'no message'}`);
        return;
      }
      try {
        this.#onMessage(message);
      } catch (error) {
        this.#log(`handling a ${message.channel ?? message.type} message failed: ${describe(error)}`);
      }
    });
    socket.on('error', (error: Error) => {
      this.#log(`indexer websocket: ${describe(error)}`);
    });
    socket.on('close', () => {
      resolveClosed();
      if (this.#socket === socket) this.#socket = undefined;
      if (!this.#running) return;
      const delay = this.#backoffMs[Math.min(this.#attempt, this.#backoffMs.length - 1)] ?? 1_000;
      this.#attempt += 1;
      this.#retry = setTimeout(() => this.#connect(), delay);
    });
  }

  #checkStale(): void {
    if (this.connected && Date.now() - this.#lastActivity > this.#staleMs) {
      this.#log(`indexer websocket silent for ${this.#staleMs} ms; reconnecting`);
      this.#socket?.terminate();
    }
  }
}
