import { createConnection } from 'node:net';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import { RPC_ERRORS, RpcServer } from '../src/rpc.ts';
import { Secret } from '../src/secret.ts';
import { methods } from '../src/service.ts';
import { type Harness, harness, venueOrder } from './helpers.ts';

const TOKEN = 'test-token-0123456789abcdef';

interface Client {
  call(method: string, params?: unknown): Promise<{ result?: unknown; error?: { code: number; message: string } }>;
  notifications: { method: string; params: unknown }[];
  close(): void;
}

function connect(url: string, headers: Record<string, string>): Promise<Client> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    const pending = new Map<number, (value: { result?: unknown; error?: { code: number; message: string } }) => void>();
    const notifications: { method: string; params: unknown }[] = [];
    let next = 1;
    socket.on('message', (data: WebSocket.RawData) => {
      const message = JSON.parse(data.toString()) as { id?: number; method?: string; params?: unknown };
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id)?.(message as never);
        pending.delete(message.id);
      } else if (message.method !== undefined) {
        notifications.push({ method: message.method, params: message.params });
      }
    });
    socket.once('unexpected-response', (_, response) => reject(new Error(`HTTP ${response.statusCode}`)));
    socket.once('error', reject);
    socket.once('open', () =>
      resolve({
        call(method, params) {
          const id = next++;
          socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
          return new Promise((done) => pending.set(id, done));
        },
        notifications,
        close: () => socket.close(),
      }),
    );
  });
}

let h: Harness;
let server: RpcServer;
let url: string;

beforeEach(async () => {
  h = await harness();
  server = new RpcServer({ host: '127.0.0.1', port: 0, token: new Secret(TOKEN), heartbeatMs: 1_000 }, methods(h.gateway, 'fake'));
  const address = await server.start();
  url = `ws://127.0.0.1:${address.port}/rpc`;
  // Route venue events to RPC clients, as main.ts does.
  const original = h.events.push.bind(h.events);
  h.events.push = (...events) => {
    for (const event of events) server.notify('event', event);
    return original(...events);
  };
});

afterEach(async () => {
  await server.stop();
  await h.close();
});

describe('RpcServer', () => {
  it('listens on loopback only and wants a real token', () => {
    expect(() => new RpcServer({ host: '0.0.0.0', port: 0, token: new Secret(TOKEN) }, {})).toThrow(/loopback/);
    expect(() => new RpcServer({ host: '127.0.0.1', port: 0, token: new Secret('short') }, {})).toThrow(/16 characters/);
  });

  it('refuses connections without the token or from a browser page', async () => {
    await expect(connect(url, {})).rejects.toThrow('HTTP 401');
    await expect(connect(url, { authorization: 'Bearer wrong-token-0000000000' })).rejects.toThrow('HTTP 401');
    await expect(connect(url, { authorization: `Bearer ${TOKEN}`, origin: 'https://example.com' })).rejects.toThrow(
      'HTTP 403',
    );
  });

  it('survives a refused client that breaks the connection', async () => {
    const failures: unknown[] = [];
    const note = (error: unknown): void => void failures.push(error);
    process.on('uncaughtException', note);
    try {
      const port = Number(new URL(url).port);
      for (let i = 0; i < 20; i += 1) {
        await new Promise<void>((resolve) => {
          const socket = createConnection({ host: '127.0.0.1', port }, () => {
            socket.write(
              'GET /rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
                'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGVzdC1leGFtcGxlLWtleQ==\r\n\r\n',
              () => socket.resetAndDestroy(),
            );
          });
          socket.on('error', () => undefined);
          socket.on('close', () => resolve());
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      process.off('uncaughtException', note);
    }
    expect(failures).toEqual([]);
    const client = await connect(url, { authorization: `Bearer ${TOKEN}` });
    expect((await client.call('hello')).result).toMatchObject({ venue: 'dydx' });
    client.close();
  });

  it('closes a refused connection that the client keeps open', async () => {
    const port = Number(new URL(url).port);
    const ended = await new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port, allowHalfOpen: true }, () => {
        socket.write('GET /rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
      });
      let text = '';
      socket.on('data', (data) => (text += data.toString()));
      socket.on('end', () => {
        // The server is done with this socket: what is written now meets a closed one.
        const probe = setInterval(() => socket.write('x'), 20);
        const late = setTimeout(() => {
          clearInterval(probe);
          socket.destroy();
          reject(new Error('the server kept the socket'));
        }, 1_500);
        socket.on('error', () => {
          clearInterval(probe);
          clearTimeout(late);
          resolve(text);
        });
      });
    });
    expect(ended).toMatch(/^HTTP\/1.1 401/);
  });

  it('serves the venue contract and reports errors by kind', async () => {
    const client = await connect(url, { authorization: `Bearer ${TOKEN}` });
    expect((await client.call('hello')).result).toMatchObject({
      venue: 'dydx',
      network: 'fake',
      capabilities: { native_stop: true, amend: false, reduce_only: false },
    });
    expect((await client.call('instrument', { symbol: 'BTC-USD' })).result).toEqual({
      symbol: 'BTC-USD',
      tick_size: 1,
      lot_size: 0.0001,
      min_qty: 0.0001,
    });
    expect((await client.call('nope')).error?.code).toBe(RPC_ERRORS.METHOD_NOT_FOUND);
    expect((await client.call('place', { order: { qty: -1 } })).error?.code).toBe(RPC_ERRORS.INVALID_PARAMS);
    const noKey = await client.call('place', { order: venueOrder(h.owner) });
    expect(noKey.error).toMatchObject({ code: RPC_ERRORS.VENUE_CONFIG, message: /no trading key/ });
    expect((await client.call('amend', { order: venueOrder(h.owner) })).error?.code).toBe(RPC_ERRORS.VENUE_CONFIG);

    const prepared = (await client.call('keys.prepare', { owner: h.owner, subaccount: 0 })).result as {
      authenticator: { data_base64: string };
    };
    h.fake.addAuthenticator(h.owner, 'AllOf', Buffer.from(prepared.authenticator.data_base64, 'base64'));
    expect((await client.call('keys.activate', { owner: h.owner })).result).toMatchObject({ status: 'active' });
    const listed = JSON.stringify((await client.call('keys.list')).result);
    expect(listed).not.toContain(h.keys.get(h.owner, 0)?.privateKey.reveal().slice(2) ?? 'missing');
    await new Promise((resolve) => setTimeout(resolve, 50));

    const order = venueOrder(h.owner, { price: 59_500 });
    expect((await client.call('place', { order })).result).toMatchObject([{ kind: 'accepted' }]);
    h.fake.failNext('place');
    expect((await client.call('place', { order: venueOrder(h.owner) })).error?.code).toBe(RPC_ERRORS.VENUE_UNAVAILABLE);

    await client.call('subscribe', { symbol: 'BTC-USD' });
    h.fake.setOracle('BTC-USD', 59_400);
    const deadline = Date.now() + 3_000;
    while (!client.notifications.some((n) => (n.params as { kind: string }).kind === 'filled')) {
      if (Date.now() > deadline) throw new Error(JSON.stringify(client.notifications));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(client.notifications.find((n) => (n.params as { kind: string }).kind === 'filled')).toMatchObject({
      method: 'event',
      params: { client_id: order.client_id, price: 59_500 },
    });
    expect((await client.call('lookup', { order })).result).toMatchObject({ status: 'FILLED' });
    client.close();
  });

  it('answers malformed requests without dropping the connection', async () => {
    const socket = new WebSocket(url, { headers: { authorization: `Bearer ${TOKEN}` } });
    await new Promise((resolve) => socket.once('open', resolve));
    const replies: unknown[] = [];
    socket.on('message', (data: WebSocket.RawData) => replies.push(JSON.parse(data.toString())));
    socket.send('{not json');
    socket.send(JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'hello' }]));
    socket.send(JSON.stringify({ jsonrpc: '1.0', id: 2, method: 'hello' }));
    socket.send(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'hello' }));
    const deadline = Date.now() + 2_000;
    while (replies.length < 4 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(replies).toMatchObject([
      { error: { code: RPC_ERRORS.PARSE } },
      { error: { code: RPC_ERRORS.INVALID_REQUEST } },
      { id: 2, error: { code: RPC_ERRORS.INVALID_REQUEST } },
      { id: 3, result: { venue: 'dydx' } },
    ]);
    socket.close();
  });
});
