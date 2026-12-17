/**
 * Custom sessions on the charts: which templates shade the panes (the built-in ones and the
 * user's own UTC windows), which one drives the session analytics (VWAP with σ bands, initial
 * balance, session volume profiles), and which session events raise alerts. The setup is kept in
 * the browser's local storage; it holds no secrets.
 */

import type { SessionAnalytics, SessionConfig, SessionEvent, SessionEventKind } from '@quantterminal/quant-wasm';
import { SESSION_TEMPLATES, checkTemplate, templateWindows, type NormalizedBar, type SessionTemplate } from '@quantterminal/sdk';

export const STORAGE_KEY = 'quantterminal.sessions.v1';

export const EVENT_KINDS: readonly SessionEventKind[] = [
  'session_open',
  'session_close',
  'vwap_cross_up',
  'vwap_cross_down',
  'upper_band_cross_up',
  'lower_band_cross_down',
  'ib_complete',
  'ib_break_up',
  'ib_break_down',
];

export const EVENT_LABELS: Record<SessionEventKind, string> = {
  session_open: 'Session open',
  session_close: 'Session close',
  vwap_cross_up: 'Crosses above VWAP',
  vwap_cross_down: 'Crosses below VWAP',
  upper_band_cross_up: 'Crosses above an upper band',
  lower_band_cross_down: 'Crosses below a lower band',
  ib_complete: 'Initial balance set',
  ib_break_up: 'Breaks above the IB',
  ib_break_down: 'Breaks below the IB',
};

export interface SessionSetup {
  /** Ids of the templates that shade the panes. */
  shaded: string[];
  /** Colours chosen for templates (by id), over their defaults. */
  colors: Record<string, string>;
  /** The user's own sessions (UTC windows unless they set a zone). */
  custom: SessionTemplate[];
  /** The session the analytics follow (`null`: none). */
  analytics: string | null;
  bands: number[];
  ibMinutes: number;
  profileRows: number;
  showVwap: boolean;
  showBands: boolean;
  showIb: boolean;
  showProfiles: boolean;
  /** Alert events as markers on the charts. */
  showMarkers: boolean;
  /** Event kinds that raise alerts. */
  alerts: SessionEventKind[];
}

export const DEFAULT_SETUP: SessionSetup = {
  shaded: [],
  colors: {},
  custom: [],
  analytics: null,
  bands: [1, 2, 3],
  ibMinutes: 60,
  profileRows: 24,
  showVwap: true,
  showBands: true,
  showIb: true,
  showProfiles: true,
  showMarkers: true,
  alerts: ['vwap_cross_up', 'vwap_cross_down', 'ib_break_up', 'ib_break_down'],
};

/** Every template: built-in, then custom, with the chosen colours. */
export function allTemplates(setup: SessionSetup): SessionTemplate[] {
  return [...SESSION_TEMPLATES, ...setup.custom].map((t) => ({ ...t, color: setup.colors[t.id] ?? t.color }));
}

/** A setup read back from storage, dropping anything malformed. */
export function readSetup(text: string | null): SessionSetup {
  if (text === null) return DEFAULT_SETUP;
  try {
    const raw = JSON.parse(text) as Partial<SessionSetup>;
    const custom: SessionTemplate[] = [];
    for (const t of Array.isArray(raw.custom) ? raw.custom : []) {
      try {
        custom.push(checkTemplate(t));
      } catch {
        continue;
      }
    }
    const ids = new Set([...SESSION_TEMPLATES.map((t) => t.id), ...custom.map((t) => t.id)]);
    const numbers = (xs: unknown, fallback: number[]) =>
      Array.isArray(xs) && xs.every((x) => typeof x === 'number' && x > 0) ? (xs as number[]) : fallback;
    const positive = (x: unknown, fallback: number) => (typeof x === 'number' && x > 0 ? x : fallback);
    const flag = (x: unknown, fallback: boolean) => (typeof x === 'boolean' ? x : fallback);
    return {
      shaded: (Array.isArray(raw.shaded) ? raw.shaded : []).filter((id): id is string => typeof id === 'string' && ids.has(id)),
      colors: Object.fromEntries(
        Object.entries(raw.colors ?? {}).filter(([id, c]) => ids.has(id) && typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c)),
      ),
      custom,
      analytics: typeof raw.analytics === 'string' && ids.has(raw.analytics) ? raw.analytics : null,
      bands: numbers(raw.bands, DEFAULT_SETUP.bands),
      ibMinutes: positive(raw.ibMinutes, DEFAULT_SETUP.ibMinutes),
      profileRows: Math.round(positive(raw.profileRows, DEFAULT_SETUP.profileRows)),
      showVwap: flag(raw.showVwap, true),
      showBands: flag(raw.showBands, true),
      showIb: flag(raw.showIb, true),
      showProfiles: flag(raw.showProfiles, true),
      showMarkers: flag(raw.showMarkers, true),
      alerts: (Array.isArray(raw.alerts) ? raw.alerts : DEFAULT_SETUP.alerts).filter((k): k is SessionEventKind => EVENT_KINDS.includes(k as SessionEventKind)),
    };
  } catch {
    return DEFAULT_SETUP;
  }
}

/** A user session from the manager's form, checked like the built-in ones. */
export function customSession(fields: { name: string; start: string; end: string; weekdays: number[]; color: string; timeZone?: string }, taken: readonly string[]): SessionTemplate {
  const slug = fields.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'session';
  let id = `custom_${slug}`;
  for (let n = 2; taken.includes(id); n++) id = `custom_${slug}_${n}`;
  const [sh = 0, sm = 0] = fields.start.split(':').map(Number);
  const [eh = 0, em = 0] = fields.end.split(':').map(Number);
  // A window that ends at or before its start closes the next day (22:00–02:00).
  const days = eh * 60 + em <= sh * 60 + sm ? 1 : 0;
  return checkTemplate({
    id,
    name: fields.name.trim() || 'Session',
    time_zone: fields.timeZone ?? 'UTC',
    start: fields.start,
    end: fields.end,
    days,
    weekdays: [...new Set(fields.weekdays)].sort((a, b) => a - b),
    color: fields.color,
  });
}

// -- what the chart pane draws ---------------------------------------------------------------------

export interface ShadedWindow {
  start: number;
  end: number;
  color: string;
  label: string;
}

export interface SessionProfileBox {
  start: number;
  end: number;
  bottom: number;
  top: number;
  rows: number[];
  pocRow: number;
  valueAreaLowRow: number;
  valueAreaHighRow: number;
  color: string;
}

export interface IbBox {
  start: number;
  end: number;
  ibEnd: number;
  high: number;
  low: number;
}

/** What the session layer of a chart pane draws. */
export interface SessionScene {
  shading: ShadedWindow[];
  profiles: SessionProfileBox[];
  ib: IbBox[];
}

export const EMPTY_SCENE: SessionScene = { shading: [], profiles: [], ib: [] };

/** Shaded windows of the chosen templates over `[startMs, endMs)`. */
export function shadingFor(templates: readonly SessionTemplate[], startMs: number, endMs: number): ShadedWindow[] {
  return templates.flatMap((t) => templateWindows(t, startMs, endMs).map((w) => ({ start: w.start_ms, end: w.end_ms, color: t.color, label: t.name })));
}

export function analyticsConfig(setup: SessionSetup): Partial<SessionConfig> {
  return { ib_minutes: setup.ibMinutes, bands: setup.bands, profile_rows: setup.profileRows };
}

/** A line over the bars of a pane (`NaN` where it has no value). */
export interface OverlayLine {
  name: string;
  values: number[];
  color: string;
  width: number;
  dashed: boolean;
}

const nan = (xs: readonly (number | null)[]) => xs.map((x) => x ?? Number.NaN);

/** The analytics drawn on a pane: lines (VWAP, bands, IB) and boxes (profiles, IB ranges). */
export function analyticsOverlay(
  a: SessionAnalytics,
  setup: SessionSetup,
  color: string,
): { lines: OverlayLine[]; profiles: SessionProfileBox[]; ib: IbBox[] } {
  const lines: OverlayLine[] = [];
  if (setup.showVwap) lines.push({ name: 'Session VWAP', values: nan(a.vwap), color, width: 2, dashed: false });
  if (setup.showBands) {
    for (const band of a.bands) {
      const k = band.multiplier;
      lines.push({ name: `+${k}σ`, values: nan(band.upper), color: `${color}b3`, width: 1, dashed: true });
      lines.push({ name: `−${k}σ`, values: nan(band.lower), color: `${color}b3`, width: 1, dashed: true });
    }
  }
  const profiles: SessionProfileBox[] = [];
  const ib: IbBox[] = [];
  for (const s of a.sessions) {
    if (setup.showProfiles && s.profile.bottom !== null && s.profile.top !== null && s.profile.row_volumes.length > 0) {
      profiles.push({
        start: s.start_ms,
        end: s.end_ms,
        bottom: s.profile.bottom,
        top: s.profile.top,
        rows: s.profile.row_volumes,
        pocRow: s.profile.poc_row,
        valueAreaLowRow: s.profile.value_area_low_row,
        valueAreaHighRow: s.profile.value_area_high_row,
        color,
      });
    }
    if (setup.showIb && s.ib_high !== null && s.ib_low !== null) {
      ib.push({ start: s.start_ms, end: s.end_ms, ibEnd: s.start_ms + setup.ibMinutes * 60_000, high: s.ib_high, low: s.ib_low });
    }
  }
  return { lines, profiles, ib };
}

/** A price with the decimals its size needs (97,123.46; 1.2345; 0.00001235). */
export function formatPrice(x: number): string {
  const a = Math.abs(x);
  return x.toLocaleString('en-US', { maximumFractionDigits: a >= 1000 ? 2 : a >= 1 ? 4 : 8 });
}

/** Events of the chosen kinds, as alerts. */
export interface SessionAlert {
  key: string;
  time: number;
  kind: SessionEventKind;
  price: number;
  band: number | null;
  text: string;
}

export function sessionAlerts(events: readonly SessionEvent[], kinds: readonly SessionEventKind[], label: string): SessionAlert[] {
  const wanted = new Set(kinds);
  return events
    .filter((e) => wanted.has(e.kind))
    .map((e) => ({
      key: `${e.ts_ms}:${e.kind}:${e.band ?? ''}`,
      time: e.ts_ms,
      kind: e.kind,
      price: e.price,
      band: e.band,
      text: `${label}: ${EVENT_LABELS[e.kind]}${e.band === null ? '' : ` (${e.band}σ)`} at ${formatPrice(e.price)}`,
    }));
}

/** Bars of a pane as the analytics take them. */
export function sessionBars(bars: readonly NormalizedBar[]) {
  return {
    tsOpenMs: bars.map((b) => b.ts_open),
    high: bars.map((b) => b.high),
    low: bars.map((b) => b.low),
    close: bars.map((b) => b.close),
    volume: bars.map((b) => b.volume),
  };
}
