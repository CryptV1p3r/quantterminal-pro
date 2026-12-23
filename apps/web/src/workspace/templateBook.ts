/**
 * Chart templates: a look (colours, lines, labels, time scale) under a name. They live in the
 * offline workspace document beside the layouts. A template says nothing about orders, positions
 * and alerts, so that choosing one never hides an open order.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';

import { lookOf, readChartSettings, type ChartLook, type ChartSettings } from '../chart/settings.ts';
import { KeptList } from '../collab/keptList.ts';
import type { OfflineWorkspace } from '../offline/workspace.ts';
import { MAX_NAME } from './layoutBook.ts';

export interface ChartTemplate {
  id: string;
  name: string;
  savedAt: number;
  look: ChartLook;
}

interface StoredTemplate {
  id: string;
  name: string;
  savedAt: number;
  /** The look as JSON text: one value that a merge takes whole. */
  look: string;
}

export function parseTemplate(id: string, value: unknown): StoredTemplate | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.name !== 'string' || v.name.trim() === '' || typeof v.look !== 'string') return null;
  try {
    const look: unknown = JSON.parse(v.look);
    if (typeof look !== 'object' || look === null) return null;
  } catch {
    return null;
  }
  return { id, name: v.name.slice(0, MAX_NAME), savedAt: typeof v.savedAt === 'number' ? v.savedAt : 0, look: v.look };
}

/** Values this version does not know, or that are out of range, fall back to the default look. */
export const openTemplate = (s: StoredTemplate): ChartTemplate => ({ id: s.id, name: s.name, savedAt: s.savedAt, look: lookOf(readChartSettings(JSON.parse(s.look))) });
export const storeTemplate = (t: ChartTemplate): StoredTemplate => ({ id: t.id, name: t.name, savedAt: t.savedAt, look: JSON.stringify(t.look) });

/** The template the charts look like now. */
export function templateOf(templates: readonly ChartTemplate[], settings: ChartSettings): ChartTemplate | null {
  const look = lookOf(settings);
  const keys = Object.keys(look) as (keyof ChartLook)[];
  return templates.find((t) => keys.every((key) => t.look[key] === look[key])) ?? null;
}

export interface TemplateBook {
  templates: readonly ChartTemplate[];
  /** Saves the look of `settings` as `name`, over the template of that name when there is one. */
  save: (name: string, settings: ChartSettings) => void;
  rename: (id: string, name: string) => void;
  remove: (id: string) => void;
}

export function useTemplateBook(workspace: OfflineWorkspace | null, loaded: boolean): TemplateBook {
  const [templates, setTemplates] = useState<readonly ChartTemplate[]>([]);
  const [kept] = useState(
    () => new KeptList<ChartTemplate, StoredTemplate>({ store: storeTemplate, parse: parseTemplate, materialize: openTemplate, compare: (a, b) => a.name.localeCompare(b.name), onChange: setTemplates }),
  );

  useEffect(() => {
    if (workspace === null || !loaded) return undefined;
    kept.open(workspace.templates);
    return () => kept.close();
  }, [workspace, loaded, kept]);

  const save = useCallback(
    (raw: string, settings: ChartSettings) => {
      const name = raw.trim().slice(0, MAX_NAME);
      const same = kept.items.find((t) => t.name.toLowerCase() === name.toLowerCase());
      const template: ChartTemplate = { id: same?.id ?? crypto.randomUUID(), name, savedAt: Date.now(), look: lookOf(settings) };
      kept.set([...kept.items.filter((t) => t.id !== template.id), template]);
    },
    [kept],
  );
  const rename = useCallback((id: string, name: string) => kept.set(kept.items.map((t) => (t.id === id && name.trim() !== '' ? { ...t, name: name.trim().slice(0, MAX_NAME) } : t))), [kept]);
  const remove = useCallback((id: string) => kept.set(kept.items.filter((t) => t.id !== id)), [kept]);
  return useMemo(() => ({ templates, save, rename, remove }), [templates, save, rename, remove]);
}
