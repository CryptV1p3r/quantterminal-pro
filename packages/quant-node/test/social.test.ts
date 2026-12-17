/**
 * The native addon's marketplace sandbox and social functions return exactly what the
 * WebAssembly build returns (which the WASM tests pin to the specification backtests and the
 * plain-Python social reference).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as wasm from '@quantterminal/quant-wasm';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  sandboxAuditIndicator,
  sandboxBacktest,
  sandboxIndicator,
  sandboxInspect,
  sandboxValidate,
  socialReputation,
  socialScreen,
  socialSharpeContributions,
  trackRecord,
  type PostInput,
  type ResolvedCall,
  type TrackPoint,
} from '../src/index.ts';

const root = new URL('../../../', import.meta.url);
const path = (p: string): string => fileURLToPath(new URL(p, root));
const read = (p: string): string => readFileSync(path(p), 'utf8');
const q = JSON.parse(read('fixtures/quant/bars.json')) as Record<string, number[]>;
const bars = { open: q.open!, high: q.high!, low: q.low!, close: q.close!, volume: q.volume!, tsOpenMs: q.ts_open! };
const ema = new Uint8Array(readFileSync(path('fixtures/marketplace/qt_ema_cross.wasm')));
const z = new Uint8Array(readFileSync(path('fixtures/marketplace/qt_zscore.wasm')));
const social = JSON.parse(read('fixtures/social/social.json')) as {
  reputation: { calls: ResolvedCall[]; last_activity_ts: number; now_ts: number; config: object }[];
  sharpe_contributions: { r: number[] };
  screen: { config: object; cases: { post: PostInput }[] };
  track_records: { points: TrackPoint[] }[];
};

beforeAll(() => {
  wasm.loadQuantCoreSync(readFileSync(path('packages/quant-wasm/pkg/quant_core_bg.wasm')));
});

describe('native sandbox and social functions equal the WebAssembly build', () => {
  it('inspects, runs and audits modules identically', () => {
    expect(sandboxInspect(ema)).toEqual(wasm.sandboxInspect(ema));
    expect(sandboxBacktest(ema, bars)).toEqual(wasm.sandboxBacktest(ema, bars));
    expect(sandboxIndicator(z, bars)).toEqual(wasm.sandboxIndicator(z, bars));
    expect(sandboxAuditIndicator(z, bars)).toEqual(wasm.sandboxAuditIndicator(z, bars));
    const config = { max_trials: 8, monte_carlo: { paths: 200 } };
    expect(sandboxValidate(ema, bars, { config })).toEqual(wasm.sandboxValidate(ema, bars, { config }));
  });

  it('scores, screens and measures identically', () => {
    for (const c of social.reputation) {
      const input = { calls: c.calls, last_activity_ts: c.last_activity_ts, now_ts: c.now_ts };
      expect(socialReputation(input, c.config)).toEqual(wasm.socialReputation(input, c.config));
    }
    expect(socialSharpeContributions(social.sharpe_contributions.r)).toEqual(
      wasm.socialSharpeContributions(social.sharpe_contributions.r),
    );
    for (const c of social.screen.cases) {
      expect(socialScreen(c.post, social.screen.config)).toEqual(wasm.socialScreen(c.post, social.screen.config));
    }
    for (const c of social.track_records) {
      expect(trackRecord(c.points)).toEqual(wasm.trackRecord(c.points));
    }
  });
});
