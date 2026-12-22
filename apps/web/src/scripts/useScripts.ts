/**
 * The user's scripts, kept in the offline workspace document next to their layouts, so they
 * survive reloads and follow a signed-in user. What is typed but not saved stays on this device,
 * one entry per script in local storage, and is there after a reload.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { KeptList } from '../collab/keptList.ts';
import type { OfflineWorkspace } from '../offline/workspace.ts';
import { isScriptId, newScriptId } from './ids.ts';
import { MAX_SOURCE, UNTITLED, nameOf, type UserScript } from './model.ts';

const DRAFT_KEY = 'qt.scripts.draft.';

/** A stored value as a script, or `null` when it is not one. */
export function readScript(id: string, value: unknown): UserScript | null {
  if (!isScriptId(id) || typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.source !== 'string' || v.source.length > MAX_SOURCE) return null;
  return { id, name: typeof v.name === 'string' && v.name.trim() !== '' ? v.name.slice(0, 80) : UNTITLED, source: v.source, savedAt: typeof v.savedAt === 'number' ? v.savedAt : 0 };
}

const storage = {
  get(id: string): string | null {
    try {
      return window.localStorage.getItem(DRAFT_KEY + id);
    } catch {
      return null;
    }
  },
  set(id: string, text: string | null): void {
    try {
      if (text === null) window.localStorage.removeItem(DRAFT_KEY + id);
      else window.localStorage.setItem(DRAFT_KEY + id, text);
    } catch {
      // Storage full or unavailable: the draft lasts as long as the page.
    }
  },
};

export interface ScriptBook {
  /** By name. */
  list: readonly UserScript[];
  byId: ReadonlyMap<string, UserScript>;
  /** Whether what was kept has been read. */
  loaded: boolean;
  /** Keeps a new script and returns it. */
  create: (source: string) => UserScript;
  /** Saves the code of a script: this is what charts run. */
  save: (id: string, source: string) => void;
  remove: (id: string) => void;
  /** What was typed since the last save, or `null`. */
  draft: (id: string) => string | null;
  setDraft: (id: string, text: string | null) => void;
}

export function useScripts(workspace: OfflineWorkspace | null, ready: boolean): ScriptBook {
  const [list, setList] = useState<readonly UserScript[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [kept] = useState(
    () =>
      new KeptList<UserScript, UserScript>({
        store: (s) => s,
        parse: readScript,
        materialize: (s) => s,
        compare: (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
        onChange: setList,
      }),
  );
  const drafts = useRef(new Map<string, string | null>());

  useEffect(() => {
    if (workspace === null || !ready) return undefined;
    kept.open(workspace.scripts);
    setLoaded(true);
    return () => {
      kept.close();
      setLoaded(false);
    };
  }, [workspace, ready, kept]);

  const create = useCallback(
    (source: string) => {
      const script: UserScript = { id: newScriptId(), name: nameOf(source), source, savedAt: Date.now() };
      kept.set([...kept.items, script]);
      return script;
    },
    [kept],
  );
  const setDraft = useCallback((id: string, text: string | null) => {
    drafts.current.set(id, text);
    storage.set(id, text);
  }, []);
  const save = useCallback(
    (id: string, source: string) => {
      setDraft(id, null);
      kept.set(kept.items.map((s) => (s.id === id ? { ...s, name: nameOf(source, s.name), source, savedAt: Date.now() } : s)));
    },
    [kept, setDraft],
  );
  const remove = useCallback(
    (id: string) => {
      setDraft(id, null);
      kept.set(kept.items.filter((s) => s.id !== id));
    },
    [kept, setDraft],
  );
  const draft = useCallback((id: string) => {
    if (!drafts.current.has(id)) drafts.current.set(id, storage.get(id));
    return drafts.current.get(id) ?? null;
  }, []);
  const byId = useMemo(() => new Map(list.map((s) => [s.id, s])), [list]);
  return useMemo(() => ({ list, byId, loaded, create, save, remove, draft, setDraft }), [list, byId, loaded, create, save, remove, draft, setDraft]);
}
