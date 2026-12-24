/**
 * Which offline workspace this browser opens. A workspace belongs to one user of one OMS: user
 * ids are chosen by the OMS (every administrator is `admin`), so the id alone would show and
 * send one server's workspace to another. The name is `<address> <user id>`; an address has no
 * space, so no id can take the place of another address.
 */

import { omsBase } from '../screener/omsAlerts.ts';

/** The workspace of someone who is not signed in. */
export const LOCAL_WORKSPACE = 'local';

const LAST_KEY = 'quantterminal.workspace-user';
/** The workspace whose drawings are still in the database of an older version. */
const LEGACY_KEY = 'quantterminal.workspace-legacy';
const URL_KEY = 'qt.oms.url';

/** The workspace of a user of the OMS at `url`. */
export const workspaceKey = (url: string, userId: string): string => `${new URL(omsBase(url)).toString().replace(/\/+$/, '')} ${userId}`;

/** The IndexedDB database of a workspace. */
export const databaseOf = (key: string): string => `quantterminal-workspace:${key}`;

/** A workspace as the page names it. */
export function workspaceName(key: string): string {
  const space = key.indexOf(' ');
  return space < 0 ? key : `${key.slice(space + 1)} at ${new URL(key.slice(0, space)).host}`;
}

function read(name: string): string | null {
  try {
    return window.localStorage.getItem(name);
  } catch {
    return null;
  }
}

function write(name: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(name);
    else window.localStorage.setItem(name, value);
  } catch {
    // Storage unavailable: the next page starts from the local workspace.
  }
}

/** The workspace this browser opened last (addresses and ids are not secrets). */
export function lastWorkspace(): string {
  const last = read(LAST_KEY);
  if (last === null || last === LOCAL_WORKSPACE || last.includes(' ')) return last ?? LOCAL_WORKSPACE;
  // An older version kept the user id alone. Its OMS is the address signed in to last.
  const url = read(URL_KEY);
  if (url === null) return LOCAL_WORKSPACE;
  let key: string;
  try {
    key = workspaceKey(url, last);
  } catch {
    return LOCAL_WORKSPACE;
  }
  write(LAST_KEY, key);
  write(LEGACY_KEY, key);
  return key;
}

export const rememberWorkspace = (key: string): void => write(LAST_KEY, key);

/** After signing out, the next page (and the next person at it) starts from the local workspace. */
export const forgetWorkspace = (): void => write(LAST_KEY, null);

/** The older database whose content belongs in this workspace, if there is one left. */
export const legacyDatabase = (key: string): string | null => (read(LEGACY_KEY) === key ? databaseOf(key.slice(key.indexOf(' ') + 1)) : null);

/** Its content has been taken over. */
export const legacyDone = (): void => write(LEGACY_KEY, null);
