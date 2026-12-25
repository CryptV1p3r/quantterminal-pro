/**
 * WebSockets to the OMS. A browser cannot set headers on a WebSocket, and an address ends up in
 * logs and proxies, so the bearer token travels as a subprotocol: the page offers `qt.v1` and
 * `qt.bearer.<token in base64url>`, and the server answers with `qt.v1`. A client that cannot
 * offer subprotocols (y-webrtc's signaling) sends the token in its first message instead.
 */

import { omsBase, type OmsConnection } from '../screener/omsAlerts.ts';

const PROTOCOL = 'qt.v1';

/** `ws(s)://host/path` for the OMS at `conn.url`. */
export function omsSocketBase(conn: OmsConnection, path: string): string {
  const base = new URL(omsBase(conn.url));
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${base.toString().replace(/\/+$/, '')}${path}`;
}

/** The subprotocols a socket to the OMS offers. */
export function socketProtocols(conn: OmsConnection): string[] {
  if (conn.token === '') return [PROTOCOL];
  const bytes = String.fromCharCode(...new TextEncoder().encode(conn.token));
  return [PROTOCOL, `qt.bearer.${btoa(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`];
}

/** Where chart rooms and voice calls exchange their signals. */
export const signalingUrl = (conn: OmsConnection): string => omsSocketBase(conn, '/v1/collab/signal');
