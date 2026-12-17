/**
 * The OMS's multiplayer routes: who the caller is, rooms and their members, comment threads,
 * and the WebSocket addresses of shared documents and signaling. The bearer token comes from
 * React state; on a WebSocket it travels as the `token` query parameter (browsers cannot set
 * headers there), over the same origin the REST calls use.
 */

import { omsBase, omsRequest, type OmsConnection } from '../screener/omsAlerts.ts';

export type Role = 'view' | 'edit';

export interface Me {
  user_id: string;
  name: string;
  admin: boolean;
  /** Accounts the caller trades (the administrator owns every account and lists none). */
  accounts: string[];
}

export interface Member {
  user_id: string;
  name: string;
  role: Role;
  added_at: number;
}

export interface Room {
  room_id: string;
  name: string;
  owner_id: string;
  created_at: number;
  /** The caller's role. */
  role: Role;
  members: Member[];
  doc: string;
  comments_doc: string;
}

export interface CommentMessage {
  id: string;
  author_id: string;
  author_name: string;
  text: string;
  at: number;
}

/** A comment thread anchored at an exact price and bar time (epoch ms). */
export interface CommentThread {
  id: string;
  price: number;
  ts: number;
  symbol: string | null;
  timeframe: string | null;
  author_id: string;
  author_name: string;
  created_at: number;
  resolved: boolean;
  messages: CommentMessage[];
}

export interface DirectoryEntry {
  user_id: string;
  name: string;
}

export const whoAmI = (conn: OmsConnection) => omsRequest<Me>(conn, 'GET', '/v1/me');
export const listRooms = (conn: OmsConnection) => omsRequest<Room[]>(conn, 'GET', '/v1/rooms');
export const createRoom = (conn: OmsConnection, name: string) => omsRequest<Room>(conn, 'POST', '/v1/rooms', { name });
export const directory = (conn: OmsConnection) => omsRequest<DirectoryEntry[]>(conn, 'GET', '/v1/users/directory');
export const setMember = (conn: OmsConnection, roomId: string, userId: string, role: Role) =>
  omsRequest<Room>(conn, 'PUT', `/v1/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(userId)}`, { role });
export const removeMember = (conn: OmsConnection, roomId: string, userId: string) =>
  omsRequest<Room>(conn, 'DELETE', `/v1/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(userId)}`);
export const addThread = (
  conn: OmsConnection,
  roomId: string,
  thread: { price: number; ts: number; text: string; symbol: string | null; timeframe: string | null },
) => omsRequest<CommentThread>(conn, 'POST', `/v1/rooms/${encodeURIComponent(roomId)}/comments`, thread);
export const replyToThread = (conn: OmsConnection, roomId: string, threadId: string, text: string) =>
  omsRequest<CommentMessage>(conn, 'POST', `/v1/rooms/${encodeURIComponent(roomId)}/comments/${encodeURIComponent(threadId)}/replies`, { text });
export const resolveThread = (conn: OmsConnection, roomId: string, threadId: string, resolved: boolean) =>
  omsRequest<void>(conn, 'POST', `/v1/rooms/${encodeURIComponent(roomId)}/comments/${encodeURIComponent(threadId)}/resolve`, { resolved });

/** `ws(s)://host/path` for the OMS at `conn.url`. */
export function omsSocketBase(conn: OmsConnection, path: string): string {
  const base = new URL(omsBase(conn.url));
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${base.toString().replace(/\/+$/, '')}${path}`;
}

/** The y-webrtc signaling address, token included. */
export function signalingUrl(conn: OmsConnection): string {
  return `${omsSocketBase(conn, '/v1/collab/signal')}?token=${encodeURIComponent(conn.token)}`;
}
