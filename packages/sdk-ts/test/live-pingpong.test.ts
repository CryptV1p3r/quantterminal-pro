/**
 * Ping/pong framing over real WebSockets: a local `ws` server stands in for the venue. Binance
 * pings every 20 s and wants a pong carrying a copy of the ping's payload; the Node transport
 * must answer each one at once. Also: a combined stream session, a serverShutdown rotation and
 * a reconnect after the server drops, end to end.
 */

import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import { binanceProtocol, hyperliquidProtocol, LiveConnection } from '../src/live/connection.ts';
import { nodeSocketFactory } from '../src/live/node.ts';
import type { LiveEvent } from '../src/live/types.ts';
import { fixtureFrames } from './live-helpers.ts';

const servers: WebSocketServer[] = [];
const connections: LiveConnection[] = [];

afterEach(async () => {
  for (const c of connections.splice(0)) c.stop();
  for (const s of servers.splice(0)) {
    for (const client of s.clients) client.terminate();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

async function server(): Promise<{ wss: WebSocketServer; base: string; sockets: ServerSocket[]; urls: string[]; received: string[][] }> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  servers.push(wss);
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const sockets: ServerSocket[] = [];
  const urls: string[] = [];
  const received: string[][] = [];
  wss.on('connection', (ws, req) => {
    const inbox: string[] = [];
    received.push(inbox);
    ws.on('message', (data: Buffer) => {
      const text = data.toString('utf8');
      inbox.push(text);
      if (text === '{"method":"ping"}') ws.send('{"channel":"pong"}');
    });
    sockets.push(ws);
    urls.push(req.url ?? '');
  });
  return { wss, base: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, sockets, urls, received };
}

function until(check: () => boolean, ms = 5_000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = (): void => {
      if (check()) resolve();
      else if (Date.now() - start > ms) reject(new Error('timed out'));
      else setTimeout(tick, 5);
    };
    tick();
  });
}

describe('Node transport ping/pong framing', () => {
  it('answers every server ping with a pong echoing its payload', async () => {
    const { base, sockets } = await server();
    const pongs: Buffer[] = [];
    const conn = new LiveConnection(binanceProtocol({ base }), nodeSocketFactory(), ['btcusdt@aggTrade'], { event: () => undefined });
    connections.push(conn);
    conn.start();
    await until(() => sockets.length === 1 && conn.status.state === 'live');
    const ws = sockets[0] as ServerSocket;
    ws.on('pong', (data) => pongs.push(data));
    const payloads = [Buffer.from('1672515782136'), Buffer.from([0, 1, 2, 250, 255]), Buffer.alloc(0), Buffer.alloc(125, 7)];
    const sentAt: number[] = [];
    for (const p of payloads) {
      sentAt.push(Date.now());
      ws.ping(p);
    }
    await until(() => pongs.length === payloads.length);
    expect(pongs.map((p) => p.toString('hex'))).toEqual(payloads.map((p) => p.toString('hex')));
    expect(conn.status.pings).toBe(payloads.length);
    // Far inside Binance's one-minute deadline.
    expect(Date.now() - (sentAt[0] as number)).toBeLessThan(2_000);
  });

  it('streams a recorded combined session, rotates on serverShutdown and reconnects after a drop', async () => {
    const { base, sockets, urls } = await server();
    const events: LiveEvent[] = [];
    const opened: (number | null)[] = [];
    const conn = new LiveConnection(binanceProtocol({ base }), nodeSocketFactory(), ['btcusdt@aggTrade', 'btcusdt@kline_1m'], { event: (e) => events.push(e), opened: (gap) => opened.push(gap) }, { backoffBaseMs: 20, backoffCapMs: 100 });
    connections.push(conn);
    conn.start();
    await until(() => sockets.length === 1);
    expect(urls[0]).toBe('/stream?streams=btcusdt@aggTrade/btcusdt@kline_1m');
    const frames = fixtureFrames('binance-btcusdt.jsonl').map((f) => f.frame).filter((f) => !f.includes('serverShutdown'));
    for (const f of frames.slice(0, 200)) (sockets[0] as ServerSocket).send(f);
    await until(() => events.length === 200);
    // Maintenance notice: a second socket opens and takes over on its first frame.
    (sockets[0] as ServerSocket).send(JSON.stringify({ stream: '!serverShutdown', data: { e: 'serverShutdown', E: Date.now(), T: Date.now() + 60_000 } }));
    await until(() => sockets.length === 2);
    for (const f of frames.slice(200, 210)) (sockets[1] as ServerSocket).send(f);
    await until(() => conn.status.rotations === 1 && events.length === 210);
    await until(() => (sockets[0] as ServerSocket).readyState === 3);
    expect(opened).toEqual([null]);
    // The server drops the connection: reconnect, and report the gap for a REST backfill.
    (sockets[1] as ServerSocket).terminate();
    await until(() => sockets.length === 3 && conn.status.state === 'live');
    expect(opened.length).toBe(2);
    expect(opened[1]).not.toBeNull();
    for (const f of frames.slice(210, 220)) (sockets[2] as ServerSocket).send(f);
    await until(() => events.length === 220);
    expect(conn.status.reconnects).toBe(1);
  });

  it('subscribes Hyperliquid channels and pings on the application level', async () => {
    const { base, sockets, received: inboxes } = await server();
    const protocol = { ...hyperliquidProtocol({ url: base }), keepalive: { everyMs: 100, message: '{"method":"ping"}' } };
    const conn = new LiveConnection(protocol, nodeSocketFactory(), ['{"type":"trades","coin":"BTC"}'], { event: () => undefined });
    connections.push(conn);
    conn.start();
    await until(() => sockets.length === 1);
    const received = inboxes[0] as string[];
    await until(() => received.filter((m) => m === '{"method":"ping"}').length >= 2);
    expect(received[0]).toBe('{"method":"subscribe","subscription":{"type":"trades","coin":"BTC"}}');
    await until(() => conn.status.rttMs !== null);
    expect(conn.status.rttMs).toBeLessThan(1_000);
  });
});
