import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Huddle } from './huddle.ts';

/** The browser's side of a call, as far as a huddle touches it. */
class Socket extends EventTarget {
  static readonly OPEN = 1;
  static all: Socket[] = [];
  readyState = 0;
  readonly sent: { type: string; data?: { kind: string; to?: string; from: string } }[] = [];
  constructor(
    readonly url: string,
    readonly protocols: readonly string[],
  ) {
    super();
    Socket.all.push(this);
  }
  open(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }
  send(text: string): void {
    this.sent.push(JSON.parse(text) as Socket['sent'][number]);
  }
  close(): void {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}
class Peer extends EventTarget {
  static open = 0;
  connectionState = 'new';
  signalingState = 'stable';
  remoteDescription: unknown = null;
  readonly candidates: unknown[] = [];
  constructor() {
    super();
    Peer.open += 1;
  }
  addTrack(): void {}
  createOffer = () => Promise.resolve({ type: 'offer', sdp: 'offer' });
  createAnswer = () => Promise.resolve({ type: 'answer', sdp: 'answer' });
  setLocalDescription(d: { type: string }): Promise<void> {
    if (d.type === 'offer') this.signalingState = 'have-local-offer';
    return Promise.resolve();
  }
  setRemoteDescription(d: unknown): Promise<void> {
    this.remoteDescription = d;
    this.signalingState = 'stable';
    return Promise.resolve();
  }
  addIceCandidate(c: unknown): Promise<void> {
    this.candidates.push(c);
    return Promise.resolve();
  }
  getStats = () => Promise.resolve(new Map());
  close(): void {
    Peer.open -= 1;
  }
}
const track = () => ({ enabled: true, stopped: false, stop() { this.stopped = true; } });

const LOW = '00000000-0000-4000-8000-000000000000';
const HIGH = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let mic: ReturnType<typeof track>;
let grant: () => void;

/** A huddle whose microphone is granted and whose socket is open. */
async function joined(before: (h: Huddle) => void = () => undefined): Promise<{ huddle: Huddle; socket: Socket; hears: (user: string, data: Record<string, unknown>) => Promise<void> }> {
  const huddle = new Huddle({ url: 'http://127.0.0.1:8710', token: 'example' }, 'r1');
  before(huddle);
  const done = huddle.join();
  grant();
  await done;
  const socket = Socket.all[0];
  if (socket === undefined) throw new Error('no socket');
  socket.open();
  const hears = async (user: string, data: Record<string, unknown>) => {
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'publish', topic: 'huddle:r1', data, sender: { id: user, name: user } }) }));
    await settle();
  };
  return { huddle, socket, hears };
}

beforeEach(() => {
  Socket.all = [];
  Peer.open = 0;
  mic = track();
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('RTCPeerConnection', Peer);
  vi.stubGlobal('Audio', class { srcObject = null; });
  vi.stubGlobal('window', { setInterval: () => 0, clearInterval: () => undefined });
  const stream = { getAudioTracks: () => [mic], getTracks: () => [mic] };
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => new Promise((resolve) => (grant = () => resolve(stream))) } });
});
afterEach(() => vi.unstubAllGlobals());

const users = (h: Huddle) => h.peers().map((p) => p.userId);

describe('a voice huddle', () => {
  it('sends the token as a subprotocol, not in the address', async () => {
    const { socket } = await joined();
    expect(socket.url).toBe('ws://127.0.0.1:8710/v1/collab/signal');
    expect(socket.protocols[0]).toBe('qt.v1');
    expect(socket.protocols).toHaveLength(2);
  });

  it('keeps the microphone off when it was muted before joining', async () => {
    const { huddle } = await joined((h) => h.setMuted(true));
    expect(huddle.muted).toBe(true);
    expect(mic.enabled).toBe(false);
  });

  it('stops the microphone when it is left while the browser asks for it', async () => {
    const huddle = new Huddle({ url: 'http://127.0.0.1:8710', token: 'example' }, 'r1');
    const done = huddle.join();
    huddle.leave();
    grant();
    await done;
    expect(mic.stopped).toBe(true);
    expect(Socket.all).toEqual([]);
    expect(huddle.state).toBe('idle');
  });

  it('closes a socket that has not opened yet when it is left', async () => {
    const huddle = new Huddle({ url: 'http://127.0.0.1:8710', token: 'example' }, 'r1');
    const done = huddle.join();
    grant();
    await done;
    huddle.leave();
    expect(Socket.all[0]?.readyState).toBe(3);
    expect(huddle.state).toBe('idle');
    expect(mic.stopped).toBe(true);
  });

  it('takes the messages of a link only from the user it is with', async () => {
    const { huddle, hears } = await joined();
    await hears('alice', { kind: 'offer', from: LOW, sdp: { type: 'offer', sdp: 'a' } });
    expect(users(huddle)).toEqual(['alice']);
    const open = Peer.open;
    await hears('mallory', { kind: 'bye', from: LOW });
    await hears('mallory', { kind: 'answer', from: LOW, sdp: { type: 'answer', sdp: 'm' } });
    expect(users(huddle)).toContain('alice');
    expect(Peer.open).toBe(open);
    // The other user can still call, but under their own name and beside the first link.
    await hears('mallory', { kind: 'offer', from: LOW, sdp: { type: 'offer', sdp: 'm' } });
    expect(users(huddle)).toEqual(['alice', 'mallory']);
    await hears('alice', { kind: 'bye', from: LOW });
    expect(users(huddle)).toEqual(['mallory']);
  });

  it('drops the links of a user who lost the room', async () => {
    const { huddle, hears } = await joined();
    await hears('alice', { kind: 'offer', from: LOW, sdp: { type: 'offer', sdp: 'a' } });
    await hears('bob', { kind: 'hello', from: HIGH });
    expect(users(huddle)).toEqual(['alice', 'bob']);
    huddle.dropUser('alice');
    expect(users(huddle)).toEqual(['bob']);
    expect(Peer.open).toBe(1);
  });

  it('opens a few links for each user and a bounded number in total', async () => {
    const { huddle, hears } = await joined();
    for (let i = 0; i < 20; i += 1) await hears('mallory', { kind: 'offer', from: `m${i}`, sdp: { type: 'offer', sdp: 'm' } });
    expect(huddle.peers()).toHaveLength(4);
    // The newest ones: someone who reloads the page is not shut out by the links they left.
    expect(huddle.peers().map((p) => p.peerId)).toContain('m19');
    for (let i = 0; i < 60; i += 1) await hears(`u${i}`, { kind: 'offer', from: LOW, sdp: { type: 'offer', sdp: 'u' } });
    expect(huddle.peers()).toHaveLength(32);
    expect(Peer.open).toBe(32);
  });

  it('keeps a bounded number of early candidates', async () => {
    const { socket, hears } = await joined();
    await hears('bob', { kind: 'hello', from: HIGH });
    for (let i = 0; i < 500; i += 1) await hears('bob', { kind: 'ice', from: HIGH, candidate: { candidate: String(i) } });
    const add = vi.spyOn(Peer.prototype, 'addIceCandidate');
    await hears('bob', { kind: 'answer', from: HIGH, sdp: { type: 'answer', sdp: 'b' } });
    expect(socket.sent.some((m) => m.data?.kind === 'offer')).toBe(true);
    expect(add).toHaveBeenCalledTimes(64);
  });
});
