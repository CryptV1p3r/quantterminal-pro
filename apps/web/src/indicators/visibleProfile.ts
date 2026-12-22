/**
 * Volume profile of the bars on screen: how much traded at each price, split into bars that rose
 * and bars that fell, with the point of control and the value area. It follows the chart as it is
 * scrolled and zoomed, so it is computed while drawing and not with the other indicators.
 */

import { volumeProfile, type IndicatorSpec, type VolumeProfile } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';
import { PluginBase } from '@tradingview/lwc-toolkit/plugin-base';
import type { IPrimitivePaneRenderer, IPrimitivePaneView, PrimitivePaneViewZOrder } from 'lightweight-charts';

import { alpha, PALETTE } from '../ui/palette.ts';

export const VISIBLE_PROFILE: IndicatorSpec = {
  id: 'volume_profile_visible',
  name: 'Volume Profile Visible Range',
  category: 'volume',
  overlay: true,
  inputs: ['high', 'low', 'volume'],
  params: [
    { name: 'rows', type: 'int', default: 24, min: 4, max: 200 },
    { name: 'value_area', type: 'float', default: 70, min: 10, max: 100 },
    { name: 'width', type: 'float', default: 30, min: 5, max: 100 },
    { name: 'side', type: 'choice', default: 'right', options: ['right', 'left'] },
  ],
  outputs: [],
  reference: 'definitional',
};

export interface ProfileSettings {
  rows: number;
  /** Share of the volume in the value area, in percent. */
  valueArea: number;
  /** Length of the longest row, in percent of the chart. */
  width: number;
  side: 'left' | 'right';
}

export interface SplitProfile extends VolumeProfile {
  /** The part of each row that traded in bars that did not fall. */
  up_volumes: number[];
}

/** The profile of `bars`, or `null` when they have no height or no volume. */
export function splitProfile(bars: readonly NormalizedBar[], rows: number, valueArea: number): SplitProfile | null {
  if (bars.length === 0) return null;
  const high = bars.map((b) => b.high);
  const low = bars.map((b) => b.low);
  const all = volumeProfile(high, low, bars.map((b) => b.volume), rows, valueArea / 100);
  if (!(all.top > all.bottom) || !all.row_volumes.some((v) => v > 0)) return null;
  // The rows span the bars' prices whatever the volumes are, so both profiles have the same ones.
  const up = volumeProfile(high, low, bars.map((b) => (b.close >= b.open ? b.volume : 0)), rows, valueArea / 100);
  return { ...all, up_volumes: up.row_volumes };
}

type Target = Parameters<IPrimitivePaneRenderer['draw']>[0];

export class VisibleProfile extends PluginBase {
  private bars: readonly NormalizedBar[] = [];
  private settings: ProfileSettings | null = null;
  private known: { bars: readonly NormalizedBar[]; key: string; profile: SplitProfile | null } | null = null;
  private readonly view: IPrimitivePaneView;

  constructor() {
    super();
    const renderer: IPrimitivePaneRenderer = { draw: (target) => this.draw(target) };
    this.view = { zOrder: (): PrimitivePaneViewZOrder => 'bottom', renderer: () => renderer };
  }

  /** `null` hides it. */
  set(bars: readonly NormalizedBar[], settings: ProfileSettings | null): void {
    this.bars = bars;
    this.settings = settings;
    this.requestUpdate();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.view];
  }

  private profile(from: number, to: number, { rows, valueArea }: ProfileSettings): SplitProfile | null {
    const key = `${from}:${to}:${rows}:${valueArea}`;
    if (this.known === null || this.known.bars !== this.bars || this.known.key !== key) this.known = { bars: this.bars, key, profile: splitProfile(this.bars.slice(from, to + 1), rows, valueArea) };
    return this.known.profile;
  }

  private draw(target: Target): void {
    const { settings } = this;
    const range = this.chart.timeScale().getVisibleLogicalRange();
    if (settings === null || range === null) return;
    const from = Math.max(0, Math.ceil(range.from));
    const to = Math.min(this.bars.length - 1, Math.floor(range.to));
    const profile = to < from ? null : this.profile(from, to, settings);
    if (profile === null) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const { bottom, top, row_volumes: volumes, up_volumes: ups } = profile;
      const step = (top - bottom) / volumes.length;
      const most = Math.max(...volumes);
      const longest = (mediaSize.width * settings.width) / 100;
      const y = (price: number) => this.series.priceToCoordinate(price);
      // A bar grows from the edge of the chart towards its middle.
      const bar = (start: number, length: number, y0: number, y1: number, color: string) => {
        ctx.fillStyle = color;
        ctx.fillRect(settings.side === 'left' ? start : mediaSize.width - start - length, y0, length, y1 - y0);
      };
      volumes.forEach((volume, i) => {
        const [upper, lower] = [y(bottom + (i + 1) * step), y(bottom + i * step)];
        if (upper === null || lower === null || volume <= 0) return;
        const [y0, y1] = [Math.min(upper, lower) + 0.5, Math.max(upper, lower) - 0.5];
        const strength = i >= profile.value_area_low_row && i <= profile.value_area_high_row ? 0.32 : 0.15;
        const up = Math.min(volume, ups[i] ?? 0);
        const upLength = (up / most) * longest;
        bar(0, upLength, y0, Math.max(y1, y0 + 0.5), alpha(PALETTE.up, strength));
        bar(upLength, ((volume - up) / most) * longest, y0, Math.max(y1, y0 + 0.5), alpha(PALETTE.down, strength));
      });
      const poc = y(bottom + (profile.poc_row + 0.5) * step);
      if (poc !== null) {
        ctx.strokeStyle = alpha(PALETTE.warn, 0.9);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, Math.round(poc) + 0.5);
        ctx.lineTo(mediaSize.width, Math.round(poc) + 0.5);
        ctx.stroke();
      }
    });
  }
}
