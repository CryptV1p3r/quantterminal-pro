import { beforeEach, describe, expect, it, vi } from 'vitest';

import { databaseOf, forgetWorkspace, lastWorkspace, legacyDatabase, legacyDone, LOCAL_WORKSPACE, rememberWorkspace, workspaceKey, workspaceName } from './workspaceKey.ts';

const DESK = 'http://127.0.0.1:8710';

describe('the workspace of a signed-in user', () => {
  let store: Map<string, string>;
  beforeEach(() => {
    store = new Map();
    vi.stubGlobal('window', { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } });
  });

  it('belongs to one OMS and one user', () => {
    expect(workspaceKey(`${DESK}/`, 'admin')).toBe(workspaceKey(DESK, 'admin'));
    expect(workspaceKey(DESK, 'admin')).not.toBe(workspaceKey('https://other.example', 'admin'));
    expect(workspaceKey(DESK, 'admin')).not.toBe(workspaceKey(DESK, 'u_1'));
    expect(databaseOf(workspaceKey(DESK, 'admin'))).not.toBe(databaseOf(workspaceKey('https://other.example', 'admin')));
  });

  it('cannot be named by a user id that another OMS makes up', () => {
    const mine = workspaceKey(DESK, 'admin');
    for (const id of [mine, `${DESK} admin`, ` ${DESK} admin`, 'local']) expect(workspaceKey('https://other.example', id)).not.toBe(mine);
    expect(workspaceKey('https://other.example', 'local')).not.toBe(LOCAL_WORKSPACE);
  });

  it('opens again on the next visit, but not after signing out', () => {
    expect(lastWorkspace()).toBe(LOCAL_WORKSPACE);
    rememberWorkspace(workspaceKey(DESK, 'admin'));
    expect(lastWorkspace()).toBe(workspaceKey(DESK, 'admin'));
    forgetWorkspace();
    expect(lastWorkspace()).toBe(LOCAL_WORKSPACE);
  });

  it('is named by its user and host', () => {
    expect(workspaceName(workspaceKey('https://desk.example/oms/', 'u_1'))).toBe('u_1 at desk.example');
    expect(workspaceName(LOCAL_WORKSPACE)).toBe('local');
  });

  it('takes over, once, what an older version kept under the user id alone', () => {
    store.set('quantterminal.workspace-user', 'admin');
    store.set('qt.oms.url', `${DESK}/`);
    const key = workspaceKey(DESK, 'admin');
    expect(lastWorkspace()).toBe(key);
    // Signing in to another OMS afterwards does not give it that workspace.
    store.set('qt.oms.url', 'https://other.example');
    expect(legacyDatabase(workspaceKey('https://other.example', 'admin'))).toBeNull();
    expect(legacyDatabase(key)).toBe('quantterminal-workspace:admin');
    legacyDone();
    expect(legacyDatabase(key)).toBeNull();
    expect(lastWorkspace()).toBe(key);
  });

  it('keeps the signed-out workspace where it was', () => {
    store.set('quantterminal.workspace-user', 'local');
    expect(lastWorkspace()).toBe(LOCAL_WORKSPACE);
    expect(databaseOf(LOCAL_WORKSPACE)).toBe('quantterminal-workspace:local');
    expect(legacyDatabase(LOCAL_WORKSPACE)).toBeNull();
  });
});
