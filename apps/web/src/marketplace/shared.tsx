/** Formatting and small pieces the marketplace tabs share. */

import type { ReactNode } from 'react';

import type { Me } from '../collab/api.ts';
import type { OmsConnection } from '../screener/omsAlerts.ts';
import type { Listing, Pricing } from './api.ts';

export interface MarketContext {
  oms: OmsConnection;
  me: Me;
  trusted: ReadonlyMap<string, string>;
  listings: Listing[];
  refresh: () => Promise<void>;
  /** Runs an action, showing its error in the panel. */
  run: (task: () => Promise<void>) => Promise<void>;
  busy: boolean;
}

export const fmt = (v: number | null | undefined, digits = 2) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(digits));
export const pct = (v: number | null | undefined, digits = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(digits)} %`);
export const when = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16);

export function pricingText(p: Pricing): string {
  switch (p.model) {
    case 'free':
      return 'Free';
    case 'subscription':
      return `${fmt(p.price)} ${p.currency} / ${p.period_days ?? '?'} days`;
    case 'usage':
      return `${fmt(p.price_per_run)} ${p.currency} per run`;
    case 'performance':
      return `${pct(p.fee_rate, 0)} of copy profit above the high-water mark`;
  }
}

export function Labeled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex items-center justify-between gap-2">
      <span className="text-ink-muted">{label}</span>
      {children}
    </label>
  );
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
