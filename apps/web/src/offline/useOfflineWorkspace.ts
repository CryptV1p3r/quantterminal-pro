/**
 * Binds the workstation to its offline workspace document: drawings outside rooms are kept and
 * restored from it, and it syncs with the OMS once a user is signed in.
 */

import { useEffect, useRef, useState } from 'react';

import type { Me } from '../collab/api.ts';
import { DrawingSync } from '../collab/drawingSync.ts';
import type { Drawing } from '../drawings/model.ts';
import type { OmsConnection } from '../screener/omsAlerts.ts';
import type { WorkspaceAction } from '../workspace/state.ts';
import { lastWorkspaceUser, OfflineWorkspace, rememberWorkspaceUser, type QueuedOrder, type SyncState } from './workspace.ts';

export interface OfflineWorkspaceState {
  workspace: OfflineWorkspace | null;
  /** IndexedDB has been read. */
  loaded: boolean;
  sync: SyncState;
  orders: readonly QueuedOrder[];
  online: boolean;
}

export function useOfflineWorkspace(args: {
  drawings: readonly Drawing[];
  dispatch: (action: WorkspaceAction) => void;
  oms: OmsConnection;
  me: Me | null;
}): OfflineWorkspaceState {
  const { drawings, dispatch, oms, me } = args;
  const key = me?.user_id ?? lastWorkspaceUser();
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
    if (me !== null) rememberWorkspaceUser(me.user_id);
  }, [me]);

  // One document per user: switching users swaps the workspace's drawings.
  useEffect(() => {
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
          ...(s.text === undefined ? {} : { text: s.text }),
        }),
        apply: (change) => dispatch({ type: 'merge-drawings', upsert: change.upsert, remove: change.remove }),
        writable: () => true,
        keepPane: true,
      });
      binding.pull();
      // Drawings made before the document opened join it.
      binding.push(drawingsRef.current);
      sync.current = binding;
      setLoaded(true);
    });
    return () => {
      live = false;
      offChange();
      sync.current?.destroy();
      sync.current = null;
      // A user's drawings leave with their workspace; drawings of the signed-out workspace
      // stay on screen and join the account's workspace on the first sign-in.
      const local = key === 'local' ? [] : drawingsRef.current.filter((d) => d.room === undefined).map((d) => d.id);
      if (local.length > 0) dispatch({ type: 'merge-drawings', upsert: [], remove: local });
      opened.destroy();
    };
  }, [key, dispatch]);

  useEffect(() => {
    sync.current?.push(drawings);
  }, [drawings, loaded]);

  // Signed in: sync with the OMS (paused while the browser is offline, resumed when it is back).
  const token = oms.token;
  const url = oms.url;
  useEffect(() => {
    if (workspace === null || !loaded || me === null || me.user_id !== workspace.key || token === '') return undefined;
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
