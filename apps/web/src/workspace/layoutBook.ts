/**
 * Named layouts: saved workspaces (panes, indicators, scales, colours) under a name. They live in
 * the offline workspace document next to the drawings, so they survive reloads and follow a
 * signed-in user to their other devices.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';

import { KeptList } from '../collab/keptList.ts';
import type { OfflineWorkspace } from '../offline/workspace.ts';
import { readWorkspace, storedForm } from './persist.ts';
import type { SavedWorkspace } from './state.ts';

export interface NamedLayout {
  id: string;
  name: string;
  savedAt: number;
  saved: SavedWorkspace;
  /** Kept first on the new tab page. */
  starred: boolean;
}

interface StoredLayout {
  id: string;
  name: string;
  savedAt: number;
  /** The workspace as JSON text: one value that a merge takes whole, never half of one layout and half of another. */
  workspace: string;
  starred?: boolean;
}

export const MAX_NAME = 60;

function parse(id: string, value: unknown): StoredLayout | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.name !== 'string' || v.name.trim() === '' || typeof v.workspace !== 'string') return null;
  try {
    if (readWorkspace(JSON.parse(v.workspace)) === null) return null;
  } catch {
    return null;
  }
  return { id, name: v.name.slice(0, MAX_NAME), savedAt: typeof v.savedAt === 'number' ? v.savedAt : 0, workspace: v.workspace, starred: v.starred === true };
}

const store = (l: NamedLayout): StoredLayout => ({ id: l.id, name: l.name, savedAt: l.savedAt, workspace: JSON.stringify(storedForm(l.saved)), starred: l.starred });

export interface LayoutBook {
  layouts: readonly NamedLayout[];
  /** Saves `saved` as `name`, over the layout of that name when there is one; returns its id. */
  save: (name: string, saved: SavedWorkspace) => string;
  rename: (id: string, name: string) => void;
  star: (id: string, on: boolean) => void;
  remove: (id: string) => void;
}

export function useLayoutBook(workspace: OfflineWorkspace | null, loaded: boolean): LayoutBook {
  const [layouts, setLayouts] = useState<readonly NamedLayout[]>([]);
  const [kept] = useState(
    () =>
      new KeptList<NamedLayout, StoredLayout>({
        store,
        parse,
        materialize: (s) => ({ id: s.id, name: s.name, savedAt: s.savedAt, saved: readWorkspace(JSON.parse(s.workspace)) as SavedWorkspace, starred: s.starred === true }),
        compare: (a, b) => a.name.localeCompare(b.name),
        onChange: setLayouts,
      }),
  );

  useEffect(() => {
    if (workspace === null || !loaded) return undefined;
    kept.open(workspace.layouts);
    return () => kept.close();
  }, [workspace, loaded, kept]);

  const save = useCallback(
    (raw: string, saved: SavedWorkspace) => {
      const name = raw.trim().slice(0, MAX_NAME);
      const same = kept.items.find((l) => l.name.toLowerCase() === name.toLowerCase());
      const layout: NamedLayout = { id: same?.id ?? crypto.randomUUID(), name, savedAt: Date.now(), saved, starred: same?.starred ?? false };
      kept.set([...kept.items.filter((l) => l.id !== layout.id), layout]);
      return layout.id;
    },
    [kept],
  );
  const rename = useCallback((id: string, name: string) => kept.set(kept.items.map((l) => (l.id === id && name.trim() !== '' ? { ...l, name: name.trim().slice(0, MAX_NAME) } : l))), [kept]);
  const star = useCallback((id: string, on: boolean) => kept.set(kept.items.map((l) => (l.id === id ? { ...l, starred: on } : l))), [kept]);
  const remove = useCallback((id: string) => kept.set(kept.items.filter((l) => l.id !== id)), [kept]);
  return useMemo(() => ({ layouts, save, rename, star, remove }), [layouts, save, rename, star, remove]);
}
