/** The bars a pane draws: its series as it is, or the bricks, columns or range bars a price-driven type builds from it. */

import type { NormalizedBar } from '@quantterminal/sdk';

import { syntheticSeries } from '../chart/synthetic.ts';
import { isPriceDriven } from '../chart/types.ts';
import type { PaneState } from './state.ts';

export interface ShownBars {
  /** Identity of what is drawn: the chart starts from its newest bar when it changes. */
  key: string;
  bars: readonly NormalizedBar[];
  /** Size of a brick, box or range; `null` for bars of time. */
  step: number | null;
}

export function shownBars(pane: Pick<PaneState, 'chartType' | 'synthetic'>, bars: readonly NormalizedBar[], key: string): ShownBars {
  const { chartType: type, synthetic } = pane;
  if (!isPriceDriven(type)) return { key, bars, step: null };
  return { key: `${key} ${type} ${JSON.stringify(Object.values(synthetic))}`, ...syntheticSeries(type, bars, synthetic) };
}
