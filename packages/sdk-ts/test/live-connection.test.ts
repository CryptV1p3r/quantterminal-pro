/**
 * Connection resilience on fake timers and sockets: backoff, rotation on serverShutdown and the
 * 24 h lifetime, the liveness probe, Hyperliquid keepalive pings, control-message and
 * connection-attempt limits, offline handling and the stream pool.
 */

import { describe, expect, it } from 'vitest';
import { assignStreams, backoffDelay, binanceProtocol, ConnectionPool, hyperliquidProtocol, LiveConnection, RateWindow, type ConnectionStatus } from '../src/live/connection.ts';
import type { LiveEvent } from '../src/live/types.ts';
import { FakeTimers, fakeSockets, fixtureFrames } from './live-helpers.ts';

const AGG = (id: number, ts: number): string =>
  JSON.stringify({ stream: 'btcusdt@aggTrade', data: { e: 'aggTrade', E: ts, s: 'BTCUSDT', a: id, p: '100.5', q: '0.1', f: id, l: id, T: ts, m: false, M: true } });

function setup(streams = ['btcusdt@aggTrade', 'btcusdt@kline_1m'], protocol = binanceProtocol()) {
  const timers = new FakeTimers();
  const { factory, sockets } = fakeSockets();
  const events: LiveEvent[] = [];
  const opened: (number | null)[] = [];
  const statuses: ConnectionStatus[] = [];
  const connection = new LiveConnection(
    protocol,
    factory,
    streams,
    { event: (e) => events.push(e), opened: (gap) => opened.push(gap), status: (s) => statuses.push(s) },
    { timers, random: () => 0.5 },
  );
  return { timers, sockets, events, opened, statuses, connection };
}

describe('backoff and limits', () => {
  it('doubles with equal jitter up to the cap', () => {
    const delays = [0, 1, 2, 3, 6, 7, 20].map((a) => backoffDelay(a, 1_000, 60_000, () => 0.5));
    expect(delays).toEqual([750, 1_500, 3_000, 6_000, 45_000, 45_000, 45_000]);
    expect(backoffDelay(3, 1_000, 60_000, () => 0)).toBe(4_000);
    expect(backoffDelay(3, 1_000, 60_000, () => 1)).toBe(8_000);
  });

  it('enforces every window of a sliding limit', () => {
    const w = new RateWindow([
      { count: 2, windowMs: 1_000 },
      { count: 3, windowMs: 10_000 },
    ]);
    expect(w.delay(0)).toBe(0);
    w.record(0);
    w.record(100);
    expect(w.delay(200)).toBe(800);
    w.record(1_000);
    expect(w.delay(1_100)).toBe(8_900);
    expect(w.delay(10_000)).toBe(0);
  });
});

describe('LiveConnection', () => {
  it('opens the combined stream URL and reports the first socket without a gap', () => {
    const { sockets, opened, connection, events } = setup();
    connection.start();
    expect(sockets[0]?.url).toBe('wss://data-stream.binance.vision:443/stream?streams=btcusdt@aggTrade/btcusdt@kline_1m');
    expect(connection.status.state).toBe('connecting');
    sockets[0]?.open();
    expect(connection.status.state).toBe('live');
    expect(opened).toEqual([null]);
    sockets[0]?.push(AGG(1, 5));
    expect(events.map((e) => e.kind)).toEqual(['trade']);
  });

  it('reconnects with exponential backoff and reports the gap since the last frame', () => {
    const { timers, sockets, opened, connection } = setup();
    connection.start();
    sockets[0]?.open();
    sockets[0]?.push(AGG(1, 5));
    const lastFrame = timers.now();
    timers.advance(2_000);
    sockets[0]?.drop();
    expect(connection.status.state).toBe('reconnecting');
    timers.advance(749);
    expect(sockets.length).toBe(1);
    timers.advance(1);
    expect(sockets.length).toBe(2);
    // Accepted then dropped before any frame: the backoff keeps growing.
    sockets[1]?.open();
    sockets[1]?.drop();
    timers.advance(1_499);
    expect(sockets.length).toBe(2);
    timers.advance(1);
    expect(sockets.length).toBe(3);
    sockets[2]?.drop();
    timers.advance(3_000);
    expect(sockets.length).toBe(4);
    sockets[3]?.open();
    expect(opened).toEqual([null, lastFrame, lastFrame]);
    sockets[3]?.push(AGG(2, 6));
    expect(connection.status.attempt).toBe(0);
    expect(connection.status.reconnects).toBeGreaterThanOrEqual(3);
  });

  it('rotates make-before-break on a serverShutdown notice, losing no frame', () => {
    const { timers, sockets, opened, connection, events } = setup();
    connection.start();
    sockets[0]?.open();
    sockets[0]?.push(AGG(1, 5));
    sockets[0]?.push(JSON.stringify({ stream: '!serverShutdown', data: { e: 'serverShutdown', E: 10, T: 300_000 } }));
    expect(sockets.length).toBe(2);
    expect(sockets[1]?.url).toBe(sockets[0]?.url);
    // Both sockets deliver until the new one has spoken.
    sockets[1]?.open();
    sockets[0]?.push(AGG(2, 6));
    expect(sockets[0]?.closed).toBeNull();
    sockets[1]?.push(AGG(2, 6));
    expect(sockets[0]?.closed).toEqual({ code: 1000, reason: 'rotated' });
    sockets[1]?.push(AGG(3, 7));
    expect(events.filter((e) => e.kind === 'trade').length).toBe(4);
    expect(connection.status.rotations).toBe(1);
    expect(opened).toEqual([null]);
    // The old socket's close callback is not a failure.
    sockets[0]?.drop(1000);
    timers.advance(10_000);
    expect(sockets.length).toBe(2);
    expect(connection.status.state).toBe('live');
  });

  it('rotates before the 24 hour connection lifetime ends', () => {
    const { timers, sockets, connection } = setup();
    connection.start();
    sockets[0]?.open();
    const keepTalking = (ms: number): void => {
      for (let t = 0; t < ms; t += 20_000) {
        sockets.at(-1)?.push(AGG(t, t));
        timers.advance(20_000);
      }
    };
    keepTalking(23 * 3_600_000 + 49 * 60_000);
    expect(sockets.length).toBe(1);
    keepTalking(2 * 60_000);
    expect(sockets.length).toBe(2);
    sockets[1]?.open();
    sockets[1]?.push(AGG(1, 1));
    expect(sockets[0]?.closed?.reason).toBe('rotated');
  });

  it('probes a quiet Binance socket and replaces a dead one', () => {
    const { timers, sockets, connection } = setup();
    connection.start();
    sockets[0]?.open();
    timers.advance(30_000);
    const probe = JSON.parse(sockets[0]?.sent.at(-1) ?? '{}') as { method: string; id: number };
    expect(probe.method).toBe('LIST_SUBSCRIPTIONS');
    timers.advance(40);
    sockets[0]?.push(JSON.stringify({ result: ['btcusdt@aggTrade', 'btcusdt@kline_1m'], id: probe.id }));
    expect(connection.status.rttMs).toBe(40);
    // Silence again, and this time no answer: dead after 45 s without a frame.
    timers.advance(44_000);
    expect(sockets[0]?.closed).toBeNull();
    timers.advance(2_000);
    expect(sockets[0]?.closed?.reason).toBe('liveness timeout');
    expect(connection.status.state).toBe('reconnecting');
    timers.advance(750);
    expect(sockets.length).toBe(2);
  });

  it('counts protocol pings the transport answered as liveness', () => {
    const { timers, sockets, connection } = setup();
    connection.start();
    sockets[0]?.open();
    for (let i = 0; i < 5; i += 1) {
      timers.advance(20_000);
      sockets[0]?.handlers.ping?.(new Uint8Array([i]));
    }
    expect(connection.status.pings).toBe(5);
    expect(sockets[0]?.closed).toBeNull();
  });

  it('sends Hyperliquid subscriptions on open and a ping every 50 s', () => {
    const streams = ['{"type":"trades","coin":"BTC"}', '{"type":"l2Book","coin":"BTC","fast":true}'];
    const { timers, sockets, connection } = setup(streams, hyperliquidProtocol());
    connection.start();
    expect(sockets[0]?.url).toBe('wss://api.hyperliquid.xyz/ws');
    sockets[0]?.open();
    expect(sockets[0]?.sent.map((m) => JSON.parse(m) as unknown)).toEqual([
      { method: 'subscribe', subscription: { type: 'trades', coin: 'BTC' } },
      { method: 'subscribe', subscription: { type: 'l2Book', coin: 'BTC', fast: true } },
    ]);
    timers.advance(49_999);
    expect(sockets[0]?.sent.length).toBe(2);
    timers.advance(1);
    expect(sockets[0]?.sent.at(-1)).toBe('{"method":"ping"}');
    timers.advance(80);
    sockets[0]?.push('{"channel":"pong"}');
    expect(connection.status.rttMs).toBe(80);
    timers.advance(49_920);
    expect(sockets[0]?.sent.filter((m) => m === '{"method":"ping"}').length).toBe(2);
    sockets[0]?.push('{"channel":"pong"}');
    // Pongs keep it alive past the 60 s idle limit indefinitely.
    for (let i = 0; i < 10; i += 1) {
      timers.advance(50_000);
      sockets[0]?.push('{"channel":"pong"}');
    }
    expect(sockets[0]?.closed).toBeNull();
  });

  it('keeps control messages under the venue rate (Binance: 4 a second)', () => {
    const { timers, sockets, connection } = setup(['a@trade']);
    connection.start();
    sockets[0]?.open();
    const wanted = ['a@trade'];
    for (let i = 0; i < 10; i += 1) {
      wanted.push(`s${i}@trade`);
      connection.setStreams(wanted);
    }
    expect(sockets[0]?.sent.length).toBe(4);
    timers.advance(1_000);
    expect(sockets[0]?.sent.length).toBe(8);
    timers.advance(1_000);
    expect(sockets[0]?.sent.length).toBe(10);
    const methods = sockets[0]?.sent.map((m) => (JSON.parse(m) as { method: string; params: string[] }).params[0]);
    expect(methods).toEqual(Array.from({ length: 10 }, (_, i) => `s${i}@trade`));
    connection.setStreams(['s9@trade']);
    timers.advance(1_000);
    expect(JSON.parse(sockets[0]?.sent.at(-1) ?? '{}')).toMatchObject({ method: 'UNSUBSCRIBE', params: ['a@trade', 's0@trade', 's1@trade', 's2@trade', 's3@trade', 's4@trade', 's5@trade', 's6@trade', 's7@trade', 's8@trade'] });
  });

  it('brings a socket in line with streams that changed while it was opening', () => {
    const { sockets, connection } = setup(['a@trade', 'b@trade']);
    connection.start();
    connection.setStreams(['b@trade', 'c@trade']);
    expect(sockets[0]?.sent).toEqual([]);
    sockets[0]?.open();
    expect(sockets[0]?.sent.map((m) => JSON.parse(m) as unknown)).toMatchObject([
      { method: 'UNSUBSCRIBE', params: ['a@trade'] },
      { method: 'SUBSCRIBE', params: ['c@trade'] },
    ]);
    // Nothing is left to do when the same streams are asked for again.
    connection.setStreams(['c@trade', 'b@trade']);
    expect(sockets[0]?.sent.length).toBe(2);
  });

  it('gives up on a socket that never opens and tries another', () => {
    const { timers, sockets, connection } = setup();
    connection.start();
    timers.advance(44_000);
    expect(sockets[0]?.closed).toBeNull();
    expect(sockets[0]?.sent).toEqual([]);
    timers.advance(1_000);
    expect(sockets[0]?.closed?.reason).toBe('liveness timeout');
    timers.advance(750);
    expect(sockets.length).toBe(2);
    sockets[1]?.open();
    expect(connection.status.state).toBe('live');
  });

  it('waits out the per-IP connection attempt window', () => {
    const timers = new FakeTimers();
    const { factory, sockets } = fakeSockets();
    const attempts = new RateWindow([{ count: 3, windowMs: 60_000 }]);
    const c = new LiveConnection(binanceProtocol(), factory, ['a@trade'], { event: () => undefined }, { timers, random: () => 0, attempts, backoffBaseMs: 10 });
    c.start();
    for (let i = 0; i < 3; i += 1) {
      sockets.at(-1)?.drop();
      timers.advance(1_000);
    }
    expect(sockets.length).toBe(3);
    expect(c.status.nextAttemptMs).not.toBeNull();
    timers.advance(60_000);
    expect(sockets.length).toBe(4);
  });

  it('goes offline without retrying and reconnects when the network returns', () => {
    const { timers, sockets, connection } = setup();
    connection.start();
    sockets[0]?.open();
    connection.setNetwork(false);
    sockets[0]?.drop();
    expect(connection.status.state).toBe('offline');
    timers.advance(600_000);
    expect(sockets.length).toBe(1);
    connection.setNetwork(true);
    expect(sockets.length).toBe(2);
  });

  it('counts parse errors without dropping the socket', () => {
    const { sockets, connection, events } = setup();
    connection.start();
    sockets[0]?.open();
    sockets[0]?.push('garbage');
    sockets[0]?.push(AGG(1, 1));
    expect(connection.status.parseErrors).toBe(1);
    expect(events.length).toBe(1);
    expect(sockets[0]?.closed).toBeNull();
  });

  it('replays a recorded session through the socket', () => {
    const { sockets, connection, events } = setup(['btcusdt@aggTrade']);
    connection.start();
    sockets[0]?.open();
    const frames = fixtureFrames('binance-btcusdt.jsonl');
    for (const f of frames.slice(0, 400)) sockets[0]?.push(f.frame);
    expect(connection.status.parseErrors).toBe(0);
    expect(events.length).toBe(400);
  });

  it('stops cleanly', () => {
    const { timers, sockets, connection } = setup();
    connection.start();
    sockets[0]?.open();
    connection.stop();
    expect(sockets[0]?.closed?.reason).toBe('stopped');
    expect(connection.status.state).toBe('stopped');
    expect(timers.scheduled).toBe(0);
  });
});

describe('stream pool', () => {
  it('keeps assignments stable and fills connections up to the limit', () => {
    expect(assignStreams([], ['a', 'b', 'c'], 2)).toEqual([['a', 'b'], ['c']]);
    expect(assignStreams([['a', 'b'], ['c']], ['b', 'c', 'd', 'e'], 2)).toEqual([['b', 'd'], ['c', 'e']]);
    expect(assignStreams([['a'], ['b']], ['b'], 2)).toEqual([['b']]);
  });

  it('spreads more than 1,024 Binance streams over several sockets', () => {
    const timers = new FakeTimers();
    const { factory, sockets } = fakeSockets();
    const pool = new ConnectionPool(binanceProtocol(), factory, { event: () => undefined }, { timers });
    pool.start();
    const streams = Array.from({ length: 2_100 }, (_, i) => `s${i}@trade`);
    pool.setStreams(streams);
    expect(pool.size).toBe(3);
    expect(sockets.map((s) => new URL(s.url).searchParams.get('streams')?.split('/').length)).toEqual([1_024, 1_024, 52]);
    pool.setStreams(streams.slice(0, 1_000));
    expect(pool.size).toBe(1);
    expect(sockets[1]?.closed).not.toBeNull();
    expect(sockets[2]?.closed).not.toBeNull();
    pool.stop();
  });
});
