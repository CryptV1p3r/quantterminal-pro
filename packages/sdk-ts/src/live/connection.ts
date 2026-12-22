/**
 * Resilient venue connections, independent of the WebSocket implementation (the browser's,
 * or `ws` in Node through `./live/node`).
 *
 * - States: `idle` (no streams), `connecting`, `live`, `reconnecting` (waiting out a backoff),
 *   `offline` (the host reported no network; resumes when it returns) and `stopped`.
 * - Reconnects back off exponentially with jitter (half fixed, half random, doubling from
 *   `backoffBaseMs` to `backoffCapMs`); the attempt count resets on the first frame of a new
 *   socket, so a server that accepts and drops keeps backing off. Connection attempts also
 *   respect the venue's per-IP window (Binance 300 per 5 minutes, Hyperliquid 30 a minute).
 * - Make-before-break rotation: before the venue's connection lifetime ends (Binance 24 h) and
 *   when the venue announces a shutdown (`serverShutdown`), a second socket opens with the same
 *   streams and replaces the first on its first frame, so no message is lost. Both sockets'
 *   events pass through meanwhile; the hub, the candle builder and the book state drop duplicates.
 * - When a socket died and a new one took over, `opened` reports when frames stopped, so the
 *   hub can backfill the gap over REST.
 * - Liveness: Hyperliquid gets `{"method":"ping"}` on a fixed period. Binance pings at the
 *   protocol level (the browser answers by itself, `./live/node` answers with the ping's
 *   payload), which pages cannot see, so after a quiet spell the connection asks
 *   `LIST_SUBSCRIPTIONS`; no frame at all for `deadAfterMs` closes the socket and reconnects.
 * - Control messages go through a sliding-window limiter (Binance: 4 a second, leaving room for
 *   the pong within the 5 a second limit; Hyperliquid: 30 a second and 1,900 a minute).
 * - A socket that never opens is given up on after `deadAfterMs` too (browsers wait minutes for a
 *   handshake that hangs), and streams added or dropped while it was opening are subscribed or
 *   unsubscribed as soon as it opens.
 * - A connection carries at most `maxStreamsPerSocket` streams; `ConnectionPool` spreads more
 *   over several connections.
 */

import {
  BINANCE_CONNECTION_ATTEMPTS,
  BINANCE_CONNECTION_LIFETIME_MS,
  BINANCE_CONTROL_PER_SECOND,
  BINANCE_MAX_STREAMS_PER_SOCKET,
  BINANCE_PARAMS_PER_MESSAGE,
  BINANCE_WS_BASE,
  binanceCombinedUrl,
  binanceControl,
  parseBinanceFrame,
} from './binance.ts';
import {
  HYPERLIQUID_CONNECTION_ATTEMPTS,
  HYPERLIQUID_CONTROL_LIMITS,
  HYPERLIQUID_MAX_SUBSCRIPTIONS,
  HYPERLIQUID_PING,
  HYPERLIQUID_PING_INTERVAL_MS,
  HYPERLIQUID_WS_URL,
  hyperliquidSubscribe,
  parseHyperliquidFrame,
} from './hyperliquid.ts';
import type { LiveEvent, LiveVenue } from './types.ts';

export interface SocketHandlers {
  open(): void;
  message(data: string): void;
  close(code: number, reason: string): void;
  error(error: unknown): void;
  /** A protocol-level ping arrived and was answered (transports that can see it). */
  ping?(payload: Uint8Array): void;
}

export interface LiveSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type SocketFactory = (url: string, handlers: SocketHandlers) => LiveSocket;

interface BrowserSocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** Sockets on the WHATWG `WebSocket` (browsers answer protocol pings themselves). */
export function browserSocketFactory(ctor?: new (url: string) => BrowserSocketLike): SocketFactory {
  const Ctor = ctor ?? (globalThis as unknown as { WebSocket?: new (url: string) => BrowserSocketLike }).WebSocket;
  if (Ctor === undefined) throw new Error('no WebSocket available');
  return (url, h) => {
    const ws = new Ctor(url);
    ws.onopen = () => h.open();
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') h.message(ev.data);
    };
    ws.onclose = (ev) => h.close(ev.code, ev.reason);
    ws.onerror = (ev) => h.error(ev);
    return { send: (data) => ws.send(data), close: (code, reason) => ws.close(code, reason) };
  };
}

export interface Timers {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemTimers: Timers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

export interface RateLimit {
  count: number;
  windowMs: number;
}

/** Sliding-window limiter over one or more limits. */
export class RateWindow {
  private readonly limits: readonly RateLimit[];
  private readonly times: number[] = [];
  private readonly horizon: number;

  constructor(limits: readonly RateLimit[]) {
    if (limits.length === 0 || limits.some((l) => !(l.count >= 1 && l.windowMs > 0))) throw new RangeError('rate limits need a positive count and window');
    this.limits = limits;
    this.horizon = Math.max(...limits.map((l) => l.windowMs));
  }

  private prune(now: number): void {
    let drop = 0;
    while (drop < this.times.length && (this.times[drop] as number) <= now - this.horizon) drop += 1;
    if (drop > 0) this.times.splice(0, drop);
  }

  /** Milliseconds until one more event fits every limit (0: now). */
  delay(now: number): number {
    this.prune(now);
    let wait = 0;
    for (const l of this.limits) {
      const inWindow = this.times.filter((t) => t > now - l.windowMs);
      if (inWindow.length >= l.count) {
        const oldest = inWindow[inWindow.length - l.count] as number;
        wait = Math.max(wait, oldest + l.windowMs - now);
      }
    }
    return wait;
  }

  record(now: number): void {
    this.times.push(now);
  }

  /** Events inside the longest window. */
  get size(): number {
    return this.times.length;
  }
}

/** Equal-jitter exponential backoff: half of `min(cap, base · 2^attempt)` fixed, half random. */
export function backoffDelay(attempt: number, baseMs: number, capMs: number, random: () => number): number {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt));
  return ceiling / 2 + random() * (ceiling / 2);
}

export interface VenueProtocol {
  readonly venue: LiveVenue;
  readonly maxStreamsPerSocket: number;
  readonly controlLimits: readonly RateLimit[];
  readonly connectionLimit: RateLimit;
  /** The venue closes a connection after this long (`null`: no limit). */
  readonly lifetimeMs: number | null;
  /** Opens a replacement this long before the lifetime ends. */
  readonly rotateLeadMs: number;
  url(streams: readonly string[]): string;
  /** Messages to send once a socket opens (subscriptions the URL does not carry). */
  onOpen(streams: readonly string[]): string[];
  subscribe(streams: readonly string[], nextId: () => number): string[];
  unsubscribe(streams: readonly string[], nextId: () => number): string[];
  parse(frame: string, recvMs: number): LiveEvent[];
  /** Application-level ping on a fixed period. */
  readonly keepalive: { everyMs: number; message: string } | null;
  /** Asked after a quiet spell to prove the socket still answers. */
  readonly probe: { afterIdleMs: number; message: (id: number) => string } | null;
  /** No frame for this long: the socket is dead. */
  readonly deadAfterMs: number;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export interface BinanceProtocolOptions {
  base?: string;
  /** Server minus local clock, ms; stamps payloads that carry no time. */
  clockOffsetMs?: () => number;
}

export function binanceProtocol(options: BinanceProtocolOptions = {}): VenueProtocol {
  const base = options.base ?? BINANCE_WS_BASE;
  const offset = options.clockOffsetMs ?? (() => 0);
  return {
    venue: 'binance',
    maxStreamsPerSocket: BINANCE_MAX_STREAMS_PER_SOCKET,
    controlLimits: [{ count: BINANCE_CONTROL_PER_SECOND, windowMs: 1_000 }],
    connectionLimit: BINANCE_CONNECTION_ATTEMPTS,
    lifetimeMs: BINANCE_CONNECTION_LIFETIME_MS,
    rotateLeadMs: 10 * 60_000,
    url: (streams) => binanceCombinedUrl(streams, base),
    onOpen: () => [],
    subscribe: (streams, nextId) => chunks(streams, BINANCE_PARAMS_PER_MESSAGE).map((part) => binanceControl('SUBSCRIBE', nextId(), part)),
    unsubscribe: (streams, nextId) => chunks(streams, BINANCE_PARAMS_PER_MESSAGE).map((part) => binanceControl('UNSUBSCRIBE', nextId(), part)),
    parse: (frame, recvMs) => parseBinanceFrame(frame, recvMs, offset()),
    keepalive: null,
    probe: { afterIdleMs: 30_000, message: (id) => binanceControl('LIST_SUBSCRIPTIONS', id) },
    deadAfterMs: 45_000,
  };
}

export function hyperliquidProtocol(options: { url?: string } = {}): VenueProtocol {
  const url = options.url ?? HYPERLIQUID_WS_URL;
  return {
    venue: 'hyperliquid',
    maxStreamsPerSocket: HYPERLIQUID_MAX_SUBSCRIPTIONS,
    controlLimits: HYPERLIQUID_CONTROL_LIMITS,
    connectionLimit: HYPERLIQUID_CONNECTION_ATTEMPTS,
    lifetimeMs: null,
    rotateLeadMs: 0,
    url: () => url,
    onOpen: (streams) => streams.map((s) => hyperliquidSubscribe(s)),
    subscribe: (streams) => streams.map((s) => hyperliquidSubscribe(s)),
    unsubscribe: (streams) => streams.map((s) => hyperliquidSubscribe(s, 'unsubscribe')),
    parse: (frame, recvMs) => parseHyperliquidFrame(frame, recvMs),
    keepalive: { everyMs: HYPERLIQUID_PING_INTERVAL_MS, message: HYPERLIQUID_PING },
    probe: null,
    deadAfterMs: 75_000,
  };
}

export type ConnectionState = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'offline' | 'stopped';

export interface ConnectionStatus {
  venue: LiveVenue;
  state: ConnectionState;
  /** Failed attempts since the last good socket. */
  attempt: number;
  /** When the next attempt is due (local clock), while reconnecting. */
  nextAttemptMs: number | null;
  connectedAtMs: number | null;
  lastFrameMs: number | null;
  /** Sockets replaced after a failure. */
  reconnects: number;
  /** Make-before-break replacements (lifetime or shutdown notice). */
  rotations: number;
  /** Protocol pings answered (transports that see them). */
  pings: number;
  /** Round trip of the last ping or probe, ms. */
  rttMs: number | null;
  streams: number;
  parseErrors: number;
  lastError: string | null;
}

export interface ConnectionCallbacks {
  event(event: LiveEvent): void;
  status?(status: ConnectionStatus): void;
  /**
   * A socket became the active one. `gapSinceMs` is the local time of the last frame before a
   * failure (`null` for the first socket and for seamless rotations).
   */
  opened?(gapSinceMs: number | null): void;
  parseError?(error: unknown, frame: string): void;
}

export interface ConnectionOptions {
  timers?: Timers;
  random?: () => number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  /** Shared per-IP connection attempt window (one per venue). */
  attempts?: RateWindow;
  /** Shared control message window (Hyperliquid counts messages per IP). */
  control?: RateWindow;
}

interface Slot {
  socket: LiveSocket | null;
  streams: Set<string>;
  opened: boolean;
  firstFrame: boolean;
  closed: boolean;
  openedAt: number;
  lastFrame: number;
  timers: unknown[];
  probeId: number | null;
  probeSentAt: number | null;
  pingSentAt: number | null;
}

export class LiveConnection {
  private readonly protocol: VenueProtocol;
  private readonly factory: SocketFactory;
  private readonly callbacks: ConnectionCallbacks;
  private readonly timers: Timers;
  private readonly random: () => number;
  private readonly baseMs: number;
  private readonly capMs: number;
  private readonly attempts: RateWindow;
  private readonly control: RateWindow;
  private wanted: string[];
  private active: Slot | null = null;
  private standby: Slot | null = null;
  private retryTimer: unknown = null;
  private queue: { slot: Slot; message: string }[] = [];
  private pumpTimer: unknown = null;
  private nextControlId = 1;
  private online = true;
  private started = false;
  private everOpened = false;
  private gapSince: number | null = null;
  private readonly state: ConnectionStatus;

  constructor(protocol: VenueProtocol, factory: SocketFactory, streams: readonly string[], callbacks: ConnectionCallbacks, options: ConnectionOptions = {}) {
    if (streams.length > protocol.maxStreamsPerSocket) throw new RangeError(`at most ${protocol.maxStreamsPerSocket} streams per ${protocol.venue} connection`);
    this.protocol = protocol;
    this.factory = factory;
    this.callbacks = callbacks;
    this.timers = options.timers ?? systemTimers;
    this.random = options.random ?? Math.random;
    this.baseMs = options.backoffBaseMs ?? 1_000;
    this.capMs = options.backoffCapMs ?? 60_000;
    this.attempts = options.attempts ?? new RateWindow([protocol.connectionLimit]);
    this.control = options.control ?? new RateWindow(protocol.controlLimits);
    this.wanted = [...new Set(streams)];
    this.state = {
      venue: protocol.venue,
      state: 'idle',
      attempt: 0,
      nextAttemptMs: null,
      connectedAtMs: null,
      lastFrameMs: null,
      reconnects: 0,
      rotations: 0,
      pings: 0,
      rttMs: null,
      streams: this.wanted.length,
      parseErrors: 0,
      lastError: null,
    };
  }

  get status(): ConnectionStatus {
    return { ...this.state, lastFrameMs: this.active?.firstFrame ? this.active.lastFrame : this.state.lastFrameMs };
  }

  get streams(): readonly string[] {
    return this.wanted;
  }

  private emit(patch: Partial<ConnectionStatus>): void {
    Object.assign(this.state, patch);
    this.callbacks.status?.(this.status);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (this.wanted.length === 0) {
      this.emit({ state: 'idle' });
      return;
    }
    this.connect();
  }

  stop(): void {
    this.started = false;
    this.clearRetry();
    this.queue = [];
    if (this.pumpTimer !== null) this.timers.clearTimeout(this.pumpTimer);
    this.pumpTimer = null;
    this.dispose(this.standby, 1000, 'stopped');
    this.standby = null;
    this.dispose(this.active, 1000, 'stopped');
    this.active = null;
    this.emit({ state: 'stopped', nextAttemptMs: null, connectedAtMs: null });
  }

  /** Host network status (`navigator.onLine` and the window's online/offline events). */
  setNetwork(online: boolean): void {
    if (online === this.online) return;
    this.online = online;
    if (!this.started) return;
    if (!online) {
      this.clearRetry();
      // A socket may survive a short blip; the watchdog closes it if it does not.
      if (this.active === null) this.emit({ state: 'offline', nextAttemptMs: null });
      return;
    }
    if (this.active === null && this.wanted.length > 0) {
      this.emit({ attempt: 0 });
      this.connect();
    }
  }

  /** Changes the subscribed streams in place (control messages, rate limited). */
  setStreams(streams: readonly string[]): void {
    const next = [...new Set(streams)];
    if (next.length > this.protocol.maxStreamsPerSocket) throw new RangeError(`at most ${this.protocol.maxStreamsPerSocket} streams per ${this.protocol.venue} connection`);
    this.wanted = next;
    this.emit({ streams: next.length });
    if (!this.started) return;
    if (next.length === 0) {
      this.clearRetry();
      this.dispose(this.standby, 1000, 'no streams');
      this.standby = null;
      this.dispose(this.active, 1000, 'no streams');
      this.active = null;
      this.emit({ state: 'idle', nextAttemptMs: null, connectedAtMs: null });
      return;
    }
    // A socket still opening is brought in line when it opens (`onOpen`).
    for (const slot of [this.active, this.standby]) if (slot !== null && slot.opened) this.align(slot);
    if (this.active === null && this.retryTimer === null && this.online) this.connect();
  }

  /** Subscribes and unsubscribes an open socket until it carries exactly the wanted streams. */
  private align(slot: Slot): void {
    const wanted = new Set(this.wanted);
    const removed = [...slot.streams].filter((s) => !wanted.has(s));
    const added = this.wanted.filter((s) => !slot.streams.has(s));
    if (removed.length > 0) for (const m of this.protocol.unsubscribe(removed, () => this.nextControlId++)) this.enqueue(slot, m);
    if (added.length > 0) for (const m of this.protocol.subscribe(added, () => this.nextControlId++)) this.enqueue(slot, m);
    slot.streams = wanted;
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private connect(): void {
    if (!this.started || this.wanted.length === 0) return;
    if (!this.online) {
      this.emit({ state: 'offline', nextAttemptMs: null });
      return;
    }
    const now = this.timers.now();
    const wait = this.attempts.delay(now);
    if (wait > 0) {
      this.scheduleRetry(wait);
      return;
    }
    this.attempts.record(now);
    this.emit({ state: this.everOpened ? 'reconnecting' : 'connecting', nextAttemptMs: null });
    this.active = this.open();
  }

  private scheduleRetry(ms: number): void {
    this.clearRetry();
    const due = this.timers.now() + ms;
    this.emit({ state: this.everOpened ? 'reconnecting' : 'connecting', nextAttemptMs: due });
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, ms);
  }

  private open(): Slot {
    const slot: Slot = {
      socket: null,
      streams: new Set(this.wanted),
      opened: false,
      firstFrame: false,
      closed: false,
      openedAt: this.timers.now(),
      lastFrame: this.timers.now(),
      timers: [],
      probeId: null,
      probeSentAt: null,
      pingSentAt: null,
    };
    let url: string;
    try {
      url = this.protocol.url([...slot.streams]);
    } catch (error) {
      this.emit({ lastError: String(error) });
      slot.closed = true;
      return slot;
    }
    this.watch(slot);
    slot.socket = this.factory(url, {
      open: () => this.onOpen(slot),
      message: (data) => this.onFrame(slot, data),
      close: (code, reason) => this.onClose(slot, `closed ${code}${reason === '' ? '' : ` ${reason}`}`),
      error: (error) => this.emit({ lastError: error instanceof Error ? error.message : 'socket error' }),
      ping: () => {
        slot.lastFrame = this.timers.now();
        this.emit({ pings: this.state.pings + 1 });
      },
    });
    return slot;
  }

  private onOpen(slot: Slot): void {
    if (slot.closed) return;
    slot.opened = true;
    slot.openedAt = this.timers.now();
    slot.lastFrame = slot.openedAt;
    for (const m of this.protocol.onOpen([...slot.streams])) this.enqueue(slot, m);
    this.align(slot);
    if (this.protocol.keepalive !== null) {
      const every = this.protocol.keepalive.everyMs;
      const message = this.protocol.keepalive.message;
      const tick = (): void => {
        if (slot.closed) return;
        slot.pingSentAt = this.timers.now();
        this.enqueue(slot, message);
        slot.timers.push(this.timers.setTimeout(tick, every));
      };
      slot.timers.push(this.timers.setTimeout(tick, every));
    }
    if (this.protocol.lifetimeMs !== null) {
      const at = Math.max(0, this.protocol.lifetimeMs - this.protocol.rotateLeadMs);
      slot.timers.push(this.timers.setTimeout(() => this.rotate(slot), at));
    }
    if (slot === this.active) this.promoted(slot);
  }

  private promoted(slot: Slot): void {
    const gap = this.everOpened ? this.gapSince : null;
    this.everOpened = true;
    // The gap closes with the first frame of the new socket (it may still drop before one).
    this.emit({ state: 'live', nextAttemptMs: null, connectedAtMs: slot.openedAt });
    this.callbacks.opened?.(gap);
  }

  private watch(slot: Slot): void {
    const check = (): void => {
      if (slot.closed) return;
      const now = this.timers.now();
      const idle = now - slot.lastFrame;
      if (idle >= this.protocol.deadAfterMs) {
        this.emit({ lastError: `${slot.opened ? 'no frame' : 'no connection'} for ${Math.round(idle / 1000)} s` });
        this.onClose(slot, 'liveness timeout');
        return;
      }
      const probe = this.protocol.probe;
      if (probe !== null && slot.opened && idle >= probe.afterIdleMs && slot.probeId === null) {
        slot.probeId = this.nextControlId++;
        slot.probeSentAt = now;
        this.enqueue(slot, probe.message(slot.probeId));
      }
      slot.timers.push(this.timers.setTimeout(check, 1_000));
    };
    slot.timers.push(this.timers.setTimeout(check, 1_000));
  }

  private onFrame(slot: Slot, data: string): void {
    if (slot.closed) return;
    const now = this.timers.now();
    slot.lastFrame = now;
    if (!slot.firstFrame) {
      slot.firstFrame = true;
      if (slot === this.active) {
        this.gapSince = null;
        this.emit({ attempt: 0 });
      }
      if (slot === this.standby) this.promoteStandby();
    }
    let events: LiveEvent[];
    try {
      events = this.protocol.parse(data, now);
    } catch (error) {
      this.emit({ parseErrors: this.state.parseErrors + 1, lastError: error instanceof Error ? error.message : String(error) });
      this.callbacks.parseError?.(error, data);
      return;
    }
    for (const event of events) {
      if (event.kind === 'control' && slot.probeId !== null && event.id === slot.probeId) {
        this.emit({ rttMs: slot.probeSentAt === null ? null : now - slot.probeSentAt });
        slot.probeId = null;
        slot.probeSentAt = null;
        continue;
      }
      if (event.kind === 'pong') {
        if (slot.pingSentAt !== null) this.emit({ rttMs: now - slot.pingSentAt });
        slot.pingSentAt = null;
        continue;
      }
      if (event.kind === 'shutdown') {
        if (slot === this.active) this.rotate(slot);
        continue;
      }
      if (event.kind === 'control' && event.error !== null) this.emit({ lastError: `${this.protocol.venue} error ${event.error.code}: ${event.error.msg}` });
      if (event.kind === 'subscription' && !event.ok) this.emit({ lastError: `${this.protocol.venue} refused a subscription: ${event.detail}` });
      this.callbacks.event(event);
    }
  }

  private rotate(slot: Slot): void {
    if (slot !== this.active || this.standby !== null || !this.started) return;
    const now = this.timers.now();
    if (this.attempts.delay(now) > 0) return;
    this.attempts.record(now);
    this.standby = this.open();
  }

  private promoteStandby(): void {
    const next = this.standby;
    if (next === null) return;
    const old = this.active;
    this.standby = null;
    this.active = next;
    this.dispose(old, 1000, 'rotated');
    this.emit({ rotations: this.state.rotations + 1, state: 'live', connectedAtMs: next.openedAt });
  }

  private onClose(slot: Slot, reason: string): void {
    if (slot.closed) return;
    const lastFrame = slot.lastFrame;
    const hadFrames = slot.firstFrame;
    this.dispose(slot, 1000, reason);
    if (slot === this.standby) {
      this.standby = null;
      return;
    }
    if (slot !== this.active) return;
    this.active = null;
    if (!this.started) return;
    this.emit({ lastError: reason, connectedAtMs: null, lastFrameMs: hadFrames ? lastFrame : this.state.lastFrameMs });
    if (this.everOpened && this.gapSince === null) this.gapSince = hadFrames ? lastFrame : slot.openedAt;
    const standby = this.standby as Slot | null;
    if (standby !== null && standby.opened) {
      this.standby = null;
      this.active = standby;
      this.emit({ reconnects: this.state.reconnects + 1 });
      this.promoted(standby);
      return;
    }
    if (this.wanted.length === 0) return;
    if (!this.online) {
      this.emit({ state: 'offline', nextAttemptMs: null });
      return;
    }
    if (this.everOpened) this.emit({ reconnects: this.state.reconnects + 1 });
    const attempt = this.state.attempt;
    this.emit({ attempt: attempt + 1 });
    this.scheduleRetry(backoffDelay(attempt, this.baseMs, this.capMs, this.random));
  }

  private dispose(slot: Slot | null, code: number, reason: string): void {
    if (slot === null || slot.closed) return;
    slot.closed = true;
    for (const t of slot.timers) this.timers.clearTimeout(t);
    slot.timers = [];
    this.queue = this.queue.filter((q) => q.slot !== slot);
    try {
      slot.socket?.close(code, reason);
    } catch {
      // The socket is already gone.
    }
  }

  private enqueue(slot: Slot, message: string): void {
    this.queue.push({ slot, message });
    this.pump();
  }

  private pump(): void {
    if (this.pumpTimer !== null) return;
    while (this.queue.length > 0) {
      const now = this.timers.now();
      const wait = this.control.delay(now);
      if (wait > 0) {
        this.pumpTimer = this.timers.setTimeout(() => {
          this.pumpTimer = null;
          this.pump();
        }, wait);
        return;
      }
      const next = this.queue.shift() as { slot: Slot; message: string };
      if (next.slot.closed || next.slot.socket === null) continue;
      this.control.record(now);
      try {
        next.slot.socket.send(next.message);
      } catch (error) {
        this.emit({ lastError: error instanceof Error ? error.message : 'send failed' });
      }
    }
  }
}

/**
 * Keeps assignments stable: streams stay on their connection, new ones fill the connections
 * with room first, then new connections; emptied connections are dropped.
 */
export function assignStreams(groups: readonly (readonly string[])[], wanted: readonly string[], max: number): string[][] {
  if (max < 1) throw new RangeError('max streams per connection must be at least 1');
  const want = new Set(wanted);
  const placed = new Set<string>();
  const out = groups.map((g) =>
    g.filter((s) => {
      if (!want.has(s) || placed.has(s)) return false;
      placed.add(s);
      return true;
    }),
  );
  for (const s of want) {
    if (placed.has(s)) continue;
    let target = out.find((g) => g.length < max);
    if (target === undefined) {
      target = [];
      out.push(target);
    }
    target.push(s);
    placed.add(s);
  }
  return out.filter((g) => g.length > 0);
}

/** Several connections of one venue when the streams exceed one socket's limit. */
export class ConnectionPool {
  private readonly connections: LiveConnection[] = [];
  private readonly protocol: VenueProtocol;
  private readonly factory: SocketFactory;
  private readonly callbacks: ConnectionCallbacks;
  private readonly options: ConnectionOptions & { attempts: RateWindow; control: RateWindow };
  private online = true;
  private started = false;

  constructor(protocol: VenueProtocol, factory: SocketFactory, callbacks: ConnectionCallbacks, options: ConnectionOptions = {}) {
    this.protocol = protocol;
    this.factory = factory;
    this.callbacks = callbacks;
    this.options = { ...options, attempts: options.attempts ?? new RateWindow([protocol.connectionLimit]), control: options.control ?? new RateWindow(protocol.controlLimits) };
  }

  get size(): number {
    return this.connections.length;
  }

  statuses(): ConnectionStatus[] {
    return this.connections.map((c) => c.status);
  }

  start(): void {
    this.started = true;
    for (const c of this.connections) c.start();
  }

  stop(): void {
    this.started = false;
    for (const c of this.connections) c.stop();
    this.connections.length = 0;
  }

  setNetwork(online: boolean): void {
    this.online = online;
    for (const c of this.connections) c.setNetwork(online);
  }

  setStreams(streams: readonly string[]): void {
    const groups = assignStreams(
      this.connections.map((c) => c.streams),
      streams,
      this.protocol.maxStreamsPerSocket,
    );
    for (let i = 0; i < Math.max(groups.length, this.connections.length); i += 1) {
      const group = groups[i];
      const existing = this.connections[i];
      if (group !== undefined && existing !== undefined) {
        existing.setStreams(group);
      } else if (group !== undefined) {
        // Per-connection control limits (Binance) get their own window; per-IP ones are shared.
        const control = this.protocol.venue === 'binance' ? new RateWindow(this.protocol.controlLimits) : this.options.control;
        const c = new LiveConnection(this.protocol, this.factory, group, this.callbacks, { ...this.options, control });
        c.setNetwork(this.online);
        this.connections.push(c);
        if (this.started) c.start();
      }
    }
    while (this.connections.length > groups.length) (this.connections.pop() as LiveConnection).stop();
  }
}
