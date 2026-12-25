/**
 * A voice huddle for a room's trading desk: every participant's microphone, sent peer to peer
 * over WebRTC in a full mesh, with the OMS's signaling endpoint (`/v1/collab/signal`, topic
 * `huddle:<room id>`) carrying offers, answers and ICE candidates. The server lets any room
 * member join the topic and stamps each message with its sender's identity, which is the name
 * shown for a peer. The peer id is the sender's own claim, so a link belongs to the user and the
 * peer id together: nobody can answer, replace or end the link of someone else. Audio never
 * passes through the server, which therefore cannot end it either: when a member loses the room,
 * the others drop their links to them ({@link Huddle.dropUser}).
 *
 * To avoid two peers offering to each other at once, the one with the smaller peer id offers.
 */

import { signalingUrl, socketProtocols } from '../oms/socket.ts';
import type { OmsConnection } from '../screener/omsAlerts.ts';

export type HuddleState = 'idle' | 'joining' | 'joined' | 'failed';

export interface HuddlePeer {
  peerId: string;
  userId: string;
  name: string;
  connection: RTCPeerConnectionState | 'new';
  /** Audio bytes received from this peer so far. */
  bytesReceived: number;
  /** The last audio level heard, 0 to 1. */
  level: number;
}

interface Signal {
  kind: 'hello' | 'offer' | 'answer' | 'ice' | 'bye';
  from: string;
  to?: string;
  sdp?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
}

interface Link {
  pc: RTCPeerConnection;
  audio: HTMLAudioElement;
  pending: RTCIceCandidateInit[];
  info: HuddlePeer;
}

const PING_MS = 20_000;
const STATS_MS = 1_000;
/** Links to one user (a few devices, or a page reloaded in a hurry): the newest ones are kept. */
const MAX_USER_LINKS = 4;
const MAX_LINKS = 32;
/** Candidates that arrive before the description they belong to. */
const MAX_PENDING = 64;

const linkId = (userId: string, peerId: string): string => JSON.stringify([userId, peerId]);

function isSignal(value: unknown): value is Signal {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.from === 'string' && ['hello', 'offer', 'answer', 'ice', 'bye'].includes(v.kind as string);
}

export class Huddle {
  private readonly conn: OmsConnection;
  private readonly topic: string;
  private readonly peerId = crypto.randomUUID();
  private readonly iceServers: RTCIceServer[];
  private socket: WebSocket | null = null;
  private stream: MediaStream | null = null;
  /** By user and peer id, oldest first. */
  private readonly links = new Map<string, Link>();
  /** Counts joins and leaves: what an older join still waits for is thrown away. */
  private attempt = 0;
  private readonly listeners = new Set<() => void>();
  private timers: number[] = [];
  state: HuddleState = 'idle';
  error: string | null = null;
  muted = false;

  constructor(conn: OmsConnection, roomId: string, options: { iceServers?: RTCIceServer[] } = {}) {
    this.conn = conn;
    this.topic = `huddle:${roomId}`;
    this.iceServers = options.iceServers ?? [];
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  peers(): HuddlePeer[] {
    return [...this.links.values()].map((l) => ({ ...l.info })).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Asks for the microphone, then joins the room's huddle. */
  async join(): Promise<void> {
    if (this.state === 'joining' || this.state === 'joined') return;
    const attempt = ++this.attempt;
    this.state = 'joining';
    this.error = null;
    this.emit();
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: false });
    } catch (error) {
      if (attempt !== this.attempt) return;
      this.fail(`the microphone is unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (attempt !== this.attempt) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    for (const track of stream.getAudioTracks()) track.enabled = !this.muted;
    this.stream = stream;
    const socket = new WebSocket(signalingUrl(this.conn), socketProtocols(this.conn));
    this.socket = socket;
    socket.addEventListener('open', () => {
      if (socket !== this.socket) return socket.close();
      socket.send(JSON.stringify({ type: 'subscribe', topics: [this.topic] }));
      this.publish({ kind: 'hello', from: this.peerId });
      this.state = 'joined';
      this.emit();
    });
    socket.addEventListener('message', (event) => {
      if (socket === this.socket) this.receive(event.data);
    });
    socket.addEventListener('close', () => {
      if (socket !== this.socket) return;
      if (this.state === 'joining') this.fail('the OMS refused the huddle (is this room yours?)');
      else if (this.state === 'joined') this.leave();
    });
    this.timers.push(
      window.setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ping' }));
      }, PING_MS),
      window.setInterval(() => void this.refreshStats(), STATS_MS),
    );
  }

  private fail(message: string): void {
    this.leave();
    this.state = 'failed';
    this.error = message;
    this.emit();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    for (const track of this.stream?.getAudioTracks() ?? []) track.enabled = !muted;
    this.emit();
  }

  /** Ends the links to a user who lost the room (their other connections were closed by the server). */
  dropUser(userId: string): void {
    for (const [id, link] of [...this.links]) if (link.info.userId === userId) this.drop(id);
  }

  leave(): void {
    this.attempt += 1;
    this.publish({ kind: 'bye', from: this.peerId });
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    for (const timer of this.timers) window.clearInterval(timer);
    this.timers = [];
    for (const id of [...this.links.keys()]) this.drop(id);
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = null;
    this.state = 'idle';
    this.emit();
  }

  private publish(data: Signal): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: 'publish', topic: this.topic, data }));
  }

  private receive(raw: unknown): void {
    if (typeof raw !== 'string') return;
    let message: { type?: unknown; topic?: unknown; data?: unknown; sender?: { id?: unknown; name?: unknown } };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      return;
    }
    if (message.type === 'error' && message.topic === this.topic) {
      this.fail('the OMS refused the huddle (you are not a member of this room)');
      return;
    }
    if (message.type !== 'publish' || message.topic !== this.topic || !isSignal(message.data)) return;
    const signal = message.data;
    if (signal.from === this.peerId || (signal.to !== undefined && signal.to !== this.peerId)) return;
    const sender = message.sender;
    const who = { userId: typeof sender?.id === 'string' ? sender.id : '?', name: typeof sender?.name === 'string' ? sender.name : 'unknown' };
    void this.handle(signal, who).catch((error: unknown) => {
      this.error = error instanceof Error ? error.message : String(error);
      this.emit();
    });
  }

  private async handle(signal: Signal, who: { userId: string; name: string }): Promise<void> {
    const from = signal.from;
    const id = linkId(who.userId, from);
    switch (signal.kind) {
      case 'hello': {
        if (signal.to === undefined) this.publish({ kind: 'hello', from: this.peerId, to: from });
        if (!this.links.has(id) && this.peerId < from) {
          const link = this.link(from, who);
          if (link === null) return;
          const offer = await link.pc.createOffer();
          await link.pc.setLocalDescription(offer);
          this.publish({ kind: 'offer', from: this.peerId, to: from, sdp: offer });
        }
        return;
      }
      case 'offer': {
        if (signal.sdp === undefined) return;
        this.drop(id);
        const link = this.link(from, who);
        if (link === null) return;
        await link.pc.setRemoteDescription(signal.sdp);
        await this.flush(link);
        const answer = await link.pc.createAnswer();
        await link.pc.setLocalDescription(answer);
        this.publish({ kind: 'answer', from: this.peerId, to: from, sdp: answer });
        return;
      }
      case 'answer': {
        const link = this.links.get(id);
        if (link === undefined || signal.sdp === undefined || link.pc.signalingState !== 'have-local-offer') return;
        await link.pc.setRemoteDescription(signal.sdp);
        await this.flush(link);
        return;
      }
      case 'ice': {
        const link = this.links.get(id);
        if (link === undefined || signal.candidate === undefined) return;
        if (link.pc.remoteDescription === null) {
          if (link.pending.length < MAX_PENDING) link.pending.push(signal.candidate);
        } else await link.pc.addIceCandidate(signal.candidate);
        return;
      }
      case 'bye':
        this.drop(id);
        return;
    }
  }

  private async flush(link: Link): Promise<void> {
    const pending = link.pending.splice(0);
    for (const candidate of pending) await link.pc.addIceCandidate(candidate);
  }

  /** A new link, or `null` when the huddle is full. */
  private link(peerId: string, who: { userId: string; name: string }): Link | null {
    const own = [...this.links].filter(([, l]) => l.info.userId === who.userId);
    if (own.length >= MAX_USER_LINKS && own[0] !== undefined) this.drop(own[0][0]);
    if (this.links.size >= MAX_LINKS) return null;
    const id = linkId(who.userId, peerId);
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const audio = new Audio();
    audio.autoplay = true;
    const link: Link = { pc, audio, pending: [], info: { peerId, userId: who.userId, name: who.name, connection: 'new', bytesReceived: 0, level: 0 } };
    for (const track of this.stream?.getAudioTracks() ?? []) if (this.stream !== null) pc.addTrack(track, this.stream);
    pc.addEventListener('icecandidate', (event) => {
      if (event.candidate !== null) this.publish({ kind: 'ice', from: this.peerId, to: peerId, candidate: event.candidate.toJSON() });
    });
    pc.addEventListener('track', (event) => {
      audio.srcObject = event.streams[0] ?? new MediaStream([event.track]);
      void audio.play().catch(() => undefined);
    });
    pc.addEventListener('connectionstatechange', () => {
      link.info.connection = pc.connectionState;
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.end(id, link);
      this.emit();
    });
    this.links.set(id, link);
    this.emit();
    return link;
  }

  /** Ends this link, unless a newer one has taken its place. */
  private end(id: string, link: Link): void {
    if (this.links.get(id) === link) this.drop(id);
  }

  private drop(id: string): void {
    const link = this.links.get(id);
    if (link === undefined) return;
    this.links.delete(id);
    link.pc.close();
    link.audio.srcObject = null;
    this.emit();
  }

  private async refreshStats(): Promise<void> {
    let changed = false;
    for (const link of this.links.values()) {
      const report = await link.pc.getStats();
      let bytes = 0;
      let level = 0;
      report.forEach((stat: { type?: string; kind?: string; bytesReceived?: number; audioLevel?: number }) => {
        if (stat.type === 'inbound-rtp' && stat.kind === 'audio') {
          bytes += stat.bytesReceived ?? 0;
          level = Math.max(level, stat.audioLevel ?? 0);
        }
      });
      if (bytes !== link.info.bytesReceived || level !== link.info.level) {
        link.info.bytesReceived = bytes;
        link.info.level = level;
        changed = true;
      }
    }
    if (changed) this.emit();
  }
}
