import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

/** A WebSocket the test opens and closes. */
class Socket {
  static all: Socket[] = [];
  readyState = 0;
  readonly sent: { type: string; token?: string }[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: unknown) => void) | null = null;
  constructor(readonly url: string) {
    Socket.all.push(this);
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  send(text: string): void {
    this.sent.push(JSON.parse(text) as Socket['sent'][number]);
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const conn = { url: 'http://127.0.0.1:8710', token: 'example' };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  Socket.all = [];
  vi.stubGlobal('WebSocket', Socket);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the direct links of a room', () => {
  it('sign in with the first message of each connection, never in the address', async () => {
    const { DirectLinks } = await import('./direct.ts');
    const links = new DirectLinks(conn, 'room:r1', new Y.Doc(), () => undefined);
    links.open();
    await settle();
    const socket = Socket.all[0];
    expect(socket?.url).toBe('ws://127.0.0.1:8710/v1/collab/signal');
    socket?.open();
    expect(socket?.sent.slice(0, 2)).toEqual([
      { type: 'auth', token: 'example' },
      { type: 'subscribe', topics: ['room:r1'] },
    ]);
    expect(socket?.sent.filter((m) => m.type === 'auth')).toHaveLength(1);
    links.close();
    await settle();
  });

  it('close their signaling socket and can be opened again', async () => {
    const { DirectLinks } = await import('./direct.ts');
    const links = new DirectLinks(conn, 'room:r2', new Y.Doc(), () => undefined);
    links.open();
    await settle();
    Socket.all[0]?.open();
    links.open();
    await settle();
    expect(Socket.all[0]?.readyState).toBe(3);
    expect(Socket.all).toHaveLength(2);
    Socket.all[1]?.open();
    expect(Socket.all[1]?.sent[0]).toEqual({ type: 'auth', token: 'example' });
    links.close();
    await settle();
    expect(Socket.all[1]?.readyState).toBe(3);
    expect(Socket.all).toHaveLength(2);
  });
});
