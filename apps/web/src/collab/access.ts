/**
 * Who lost a room, or part of their rights in it. The server closes its own connections of such
 * a member, but a WebRTC link is between two browsers, so it writes each change into the `access`
 * map of the room's comments document (which only the server writes) and the browsers that stay
 * drop their links.
 */

import type * as Y from 'yjs';

import type { Role } from './api.ts';

export interface AccessChange {
  userId: string;
  /** The role now, `null` for someone who is no member any more. */
  role: Role | null;
  /** Every connection of the user was closed (removed, disabled, or with a new token). */
  ended: boolean;
}

function changeOf(userId: string, value: unknown): AccessChange {
  const { role, ended } = (typeof value === 'object' && value !== null ? value : {}) as { role?: unknown; ended?: unknown };
  if (role !== 'edit' && role !== 'view') return { userId, role: null, ended: true };
  return { userId, role, ended: ended !== false };
}

/**
 * Listens to the map once started, after the document's first sync: what the map held before is
 * history, except that a user who is no member then is none now.
 */
export function watchAccess(map: Y.Map<unknown>, listener: (changes: readonly AccessChange[]) => void): { start(): void; stop(): void } {
  const observer = (event: Y.YMapEvent<unknown>) => listener([...event.keysChanged].map((id) => changeOf(id, map.get(id))));
  let started = false;
  return {
    start() {
      if (started) return;
      started = true;
      const gone = [...map.entries()].map(([id, value]) => changeOf(id, value)).filter((c) => c.role === null);
      if (gone.length > 0) listener(gone);
      map.observe(observer);
    },
    stop() {
      if (started) map.unobserve(observer);
    },
  };
}
