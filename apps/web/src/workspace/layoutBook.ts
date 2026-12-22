/**
 * Named layouts: saved workspaces (panes, indicators, scales, colours) under a name. They live in
 * the offline workspace document next to the drawings, so they survive reloads and follow a
 * signed-in user to their other devices.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { MapSync } from '../collab/drawingSync.ts';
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
  const [layouts, setLayouts] = useState<NamedLayout[]>([]);
  const latest = useRef(layouts);
  latest.current = layouts;
  const sync = useRef<MapSync<NamedLayout, StoredLayout> | null>(null);

  useEffect(() => {
    if (workspace === null || !loaded) return undefined;
    const binding = new MapSync<NamedLayout, StoredLayout>(workspace.layouts, {
      select: () => true,
      store,
      parse,
      materialize: (s) => ({ id: s.id, name: s.name, savedAt: s.savedAt, saved: readWorkspace(JSON.parse(s.workspace)) as SavedWorkspace, starred: s.starred === true }),
      apply: ({ upsert, remove }) =>
        setLayouts((list) => {
          const incoming = new Map(upsert.map((l) => [l.id, l]));
          const kept = list.filter((l) => !remove.includes(l.id) && !incoming.has(l.id));
          return [...kept, ...incoming.values()].sort((a, b) => a.name.localeCompare(b.name));
        }),
      writable: () => true,
    });
    // Layouts of another user's document leave with it.
    setLayouts([]);
    binding.pull();
    sync.current = binding;
    return () => {
      binding.destroy();
      sync.current = null;
    };
  }, [workspace, loaded]);

  const change = useCallback((next: NamedLayout[]) => {
    const sorted = next.toSorted((a, b) => a.name.localeCompare(b.name));
    latest.current = sorted;
    setLayouts(sorted);
    sync.current?.push(sorted);
  }, []);
  const save = useCallback(
    (raw: string, saved: SavedWorkspace) => {
      const name = raw.trim().slice(0, MAX_NAME);
      const same = latest.current.find((l) => l.name.toLowerCase() === name.toLowerCase());
      const layout: NamedLayout = { id: same?.id ?? crypto.randomUUID(), name, savedAt: Date.now(), saved, starred: same?.starred ?? false };
      change([...latest.current.filter((l) => l.id !== layout.id), layout]);
      return layout.id;
    },
    [change],
  );
  const rename = useCallback((id: string, name: string) => change(latest.current.map((l) => (l.id === id && name.trim() !== '' ? { ...l, name: name.trim().slice(0, MAX_NAME) } : l))), [change]);
  const star = useCallback((id: string, on: boolean) => change(latest.current.map((l) => (l.id === id ? { ...l, starred: on } : l))), [change]);
  const remove = useCallback((id: string) => change(latest.current.filter((l) => l.id !== id)), [change]);
  return useMemo(() => ({ layouts, save, rename, star, remove }), [layouts, save, rename, star, remove]);
}
