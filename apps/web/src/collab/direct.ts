/**
 * The direct links (WebRTC) between the co-editors of a room. Peers are anonymous to each other:
 * only the server knows who may signal in the room. So when someone loses the room, every link
 * is ended and opened again through signaling, which that member can no longer reach.
 */

import { Awareness } from 'y-protocols/awareness';
import { WebrtcProvider } from 'y-webrtc';
import type * as Y from 'yjs';

import { signalingUrl } from '../oms/socket.ts';
import type { OmsConnection } from '../screener/omsAlerts.ts';

/** The part of y-webrtc's signaling connection used here (its types leave it out). */
interface SignalingSocket {
  send(message: { type: string }): void;
  on(event: 'disconnect', listener: () => void): void;
}

export class DirectLinks {
  private provider: WebrtcProvider | null = null;

  constructor(
    private readonly conn: OmsConnection,
    private readonly name: string,
    private readonly doc: Y.Doc,
    private readonly onPeers: (count: number) => void,
    private readonly iceServers: RTCIceServer[] = [],
  ) {}

  /** Opens the links, ending those there are. */
  open(): void {
    this.close();
    const provider = new WebrtcProvider(this.name, this.doc, {
      signaling: [signalingUrl(this.conn)],
      awareness: new Awareness(this.doc),
      peerOpts: { config: { iceServers: this.iceServers } },
    });
    for (const socket of provider.signalingConns as unknown as SignalingSocket[]) this.signIn(socket);
    provider.on('peers', ({ webrtcPeers }) => {
      if (this.provider === provider) this.onPeers(webrtcPeers.length);
    });
    this.provider = provider;
  }

  /** y-webrtc offers no subprotocols: the token goes ahead of the first message of each connection. */
  private signIn(socket: SignalingSocket): void {
    if (this.conn.token === '') return;
    const send = socket.send.bind(socket);
    let signedIn = false;
    socket.on('disconnect', () => (signedIn = false));
    socket.send = (message) => {
      if (!signedIn) {
        signedIn = true;
        send({ type: 'auth', token: this.conn.token } as { type: string });
      }
      send(message);
    };
  }

  close(): void {
    const provider = this.provider;
    if (provider === null) return;
    this.provider = null;
    // `destroy` alone leaves the signaling socket open, and the next provider would share it.
    provider.disconnect();
    provider.destroy();
    provider.awareness.destroy();
    this.onPeers(0);
  }
}
