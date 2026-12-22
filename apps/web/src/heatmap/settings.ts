/** What the user set on the heatmap page, kept on this device. */

import { INTENSITIES, type Intensity } from './scale.ts';
import { firstView, fitView, GROUP_LABELS, COLOR_LABELS, SIZE_LABELS, UNIVERSES, type MapFilters, type MapView, type UniverseId } from './model.ts';

const KEY = 'qt.heatmap';

export interface HeatmapSettings {
  universe: UniverseId;
  /** The last choices made on each map. */
  views: Partial<Record<string, MapView>>;
  filters: MapFilters;
  logos: boolean;
  figures: boolean;
  intensity: Intensity;
  mode: 'map' | 'table';
}

export const FIRST_SETTINGS: HeatmapSettings = {
  universe: 'sp500',
  views: {},
  filters: { unpriced: false, pegged: false, bitcoin: true },
  logos: true,
  figures: true,
  intensity: 1,
  mode: 'map',
};

const isUniverse = (value: unknown): value is UniverseId => typeof value === 'string' && (UNIVERSES.some((u) => u.id === value) || /^stored:[\w.-]{1,40}$/.test(value));
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** Settings from storage; whatever is missing or not a known choice is the default. */
export function readSettings(raw: string | null): HeatmapSettings {
  let stored: unknown;
  try {
    stored = JSON.parse(raw ?? 'null');
  } catch {
    stored = null;
  }
  if (!isObject(stored)) return FIRST_SETTINGS;
  const flag = (from: unknown, key: string, otherwise: boolean) => (isObject(from) && typeof from[key] === 'boolean' ? from[key] : otherwise);
  const views: Partial<Record<string, MapView>> = {};
  if (isObject(stored.views)) {
    for (const [id, view] of Object.entries(stored.views)) {
      if (!isUniverse(id) || !isObject(view)) continue;
      const { size, color, group } = view as Record<string, string>;
      if (size !== undefined && Object.hasOwn(SIZE_LABELS, size) && color !== undefined && Object.hasOwn(COLOR_LABELS, color) && group !== undefined && Object.hasOwn(GROUP_LABELS, group)) {
        views[id] = fitView({ universe: id, size, color, group } as MapView);
      }
    }
  }
  return {
    universe: isUniverse(stored.universe) ? stored.universe : FIRST_SETTINGS.universe,
    views,
    filters: {
      unpriced: flag(stored.filters, 'unpriced', FIRST_SETTINGS.filters.unpriced),
      pegged: flag(stored.filters, 'pegged', FIRST_SETTINGS.filters.pegged),
      bitcoin: flag(stored.filters, 'bitcoin', FIRST_SETTINGS.filters.bitcoin),
    },
    logos: flag(stored, 'logos', true),
    figures: flag(stored, 'figures', true),
    intensity: INTENSITIES.find((i) => i === stored.intensity) ?? 1,
    mode: stored.mode === 'table' ? 'table' : 'map',
  };
}

export function loadHeatmapSettings(): HeatmapSettings {
  try {
    return readSettings(window.localStorage.getItem(KEY));
  } catch {
    return FIRST_SETTINGS;
  }
}

export function saveHeatmapSettings(settings: HeatmapSettings): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // Storage unavailable: the choices last for this page.
  }
}

export const viewOf = (settings: HeatmapSettings): MapView => settings.views[settings.universe] ?? firstView(settings.universe);
