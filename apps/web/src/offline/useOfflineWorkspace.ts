/**
 * Binds the workstation to its offline workspace document: drawings outside rooms are kept and
 * restored from it, and it syncs with the OMS once a user is signed in.
 */

import { useEffect, useRef, useState } from 'react';

import type { Me } from '../collab/api.ts';
import { DrawingSync, extrasOf } from '../collab/drawingSync.ts';
import type { Drawing } from '../drawings/model.ts';
import type { OmsConnection } from '../screener/omsAlerts.ts';
import type { WorkspaceAction } from '../workspace/state.ts';
import { OfflineWorkspace, type QueuedOrder, type SyncState } from './workspace.ts';
import { lastWorkspace, LOCAL_WORKSPACE, rememberWorkspace, workspaceKey } from './workspaceKey.ts';

export interface OfflineWorkspaceState {
  workspace: OfflineWorkspace | null;
  /** IndexedDB has been read. */
  loaded: boolean;
  sync: SyncState;
  orders: readonly QueuedOrder[];
  online: boolean;
}

/** Drawings that joined an account's workspace leave the signed-out one, or they would come back after signing out. */
async function leaveLocal(ids: readonly string[]): Promise<void> {
  const local = new OfflineWorkspace(LOCAL_WORKSPACE);
  await local.loaded;
  local.removeDrawings(ids);
  local.destroy();
}

export function useOfflineWorkspace(args: {
  drawings: readonly Drawing[];
  dispatch: (action: WorkspaceAction) => void;
  oms: OmsConnection;
  me: Me | null;
}): OfflineWorkspaceState {
  const { drawings, dispatch, oms, me } = args;
  const { token, url } = oms;
  // Signed out by the user, the page has forgotten the last workspace and opens the local one.
  const key = me === null ? lastWorkspace() : workspaceKey(url, me.user_id);
  const [workspace, setWorkspace] = useState<OfflineWorkspace | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [, setVersion] = useState(0);
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine);
  const sync = useRef<DrawingSync | null>(null);
  const drawingsRef = useRef(drawings);
  drawingsRef.current = drawings;

  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  useEffect(() => {
    if (me !== null) rememberWorkspace(key);
  }, [me, key]);

  // One document per user of an OMS: switching users swaps the workspace's drawings.
  const before = useRef(key);
  useEffect(() => {
    const joined = before.current === LOCAL_WORKSPACE && key !== LOCAL_WORKSPACE;
    before.current = key;
    const opened = new OfflineWorkspace(key);
    let live = true;
    setLoaded(false);
    setWorkspace(opened);
    const offChange = opened.onChange(() => setVersion((v) => v + 1));
    void opened.loaded.then(() => {
      if (!live) return;
      const binding = new DrawingSync(opened.drawings, {
        select: (d) => d.room === undefined,
        materialize: (s) => ({
          id: s.id,
          kind: s.kind,
          anchors: s.anchors,
          instrument: s.chart,
          paneId: s.pane ?? 'p0',
          ...extrasOf(s),
        }),
        apply: (change) => dispatch({ type: 'merge-drawings', upsert: change.upsert, remove: change.remove }),
        writable: () => true,
        keepPane: true,
      });
      binding.pull();
      // Drawings made before the document opened join it.
      binding.push(drawingsRef.current);
      sync.current = binding;
      if (joined) void leaveLocal(drawingsRef.current.map((d) => d.id));
      setLoaded(true);
    });
    return () => {
      live = false;
      offChange();
      sync.current?.destroy();
      sync.current = null;
      // A user's drawings leave with their workspace; drawings of the signed-out workspace
      // stay on screen and join the account's workspace on the first sign-in.
      const local = key === LOCAL_WORKSPACE ? [] : drawingsRef.current.filter((d) => d.room === undefined).map((d) => d.id);
      if (local.length > 0) dispatch({ type: 'merge-drawings', upsert: [], remove: local });
      opened.destroy();
    };
  }, [key, dispatch]);

  useEffect(() => {
    sync.current?.push(drawings);
  }, [drawings, loaded]);

  // Signed in: sync with the OMS (paused while the browser is offline, resumed when it is back).
  useEffect(() => {
    if (workspace === null || !loaded || me === null || workspaceKey(url, me.user_id) !== workspace.key || token === '') return undefined;
    workspace.connect({ url, token }, me.user_id);
    return () => workspace.disconnect();
  }, [workspace, loaded, me, url, token]);

  return {
    workspace,
    loaded,
    sync: workspace?.getState() ?? 'local',
    orders: workspace?.orders() ?? [],
    online,
  };
}
