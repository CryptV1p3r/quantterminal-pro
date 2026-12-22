/**
 * What an indicator shows besides its lines, painted behind them: the levels an oscillator is
 * read against with the zone between them, and the filled area between two outputs (a band, or
 * Ichimoku's cloud, green and red by which line leads).
 */

import type { IndicatorSeries } from '@quantterminal/quant-wasm';
import { PluginBase } from '@tradingview/lwc-toolkit/plugin-base';
import type { AutoscaleInfo, IPrimitivePaneRenderer, IPrimitivePaneView, Logical, PrimitivePaneViewZOrder } from 'lightweight-charts';

import { alpha, PALETTE } from '../ui/palette.ts';
import type { Level } from './looks.ts';

export interface Fill {
  a: IndicatorSeries;
  b: IndicatorSeries;
  color: string;
  signed: boolean;
}

/** The name of a level, written where each of its periods starts. */
export interface Tag {
  series: IndicatorSeries;
  text: string;
  color: string;
}

export interface DecorScene {
  levels: readonly Level[];
  zone: readonly [number, number] | null;
  zoneColor: string;
  fills: readonly Fill[];
  tags: readonly Tag[];
  visible: boolean;
}

type Target = Parameters<IPrimitivePaneRenderer['draw']>[0];

const EMPTY: DecorScene = { levels: [], zone: null, zoneColor: PALETTE.muted, fills: [], tags: [], visible: false };

export class IndicatorDecor extends PluginBase {
  private scene: DecorScene = EMPTY;
  private readonly view: IPrimitivePaneView;

  constructor() {
    super();
    const renderer: IPrimitivePaneRenderer = { draw: () => undefined, drawBackground: (target) => this.draw(target) };
    this.view = { zOrder: (): PrimitivePaneViewZOrder => 'bottom', renderer: () => renderer };
  }

  setScene(scene: DecorScene): void {
    this.scene = scene;
    this.requestUpdate();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.view];
  }

  /** The bounds an oscillator is read against stay on screen, however calm the market is. */
  autoscaleInfo(): AutoscaleInfo | null {
    const { zone, visible } = this.scene;
    return zone === null || !visible ? null : { priceRange: { minValue: zone[0], maxValue: zone[1] } };
  }

  private draw(target: Target): void {
    const { levels, zone, zoneColor, fills, tags, visible } = this.scene;
    if (!visible) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const y = (price: number) => this.series.priceToCoordinate(price);
      if (zone !== null) {
        const [bottom, top] = [y(zone[0]), y(zone[1])];
        if (bottom !== null && top !== null) {
          ctx.fillStyle = alpha(zoneColor, 0.07);
          ctx.fillRect(0, Math.min(top, bottom), mediaSize.width, Math.abs(bottom - top));
        }
      }
      ctx.save();
      ctx.setLineDash([3, 4]);
      ctx.lineWidth = 1;
      for (const level of levels) {
        const at = y(level.value);
        if (at === null) continue;
        ctx.strokeStyle = alpha(PALETTE.muted, level.faint === true ? 0.3 : 0.6);
        ctx.beginPath();
        ctx.moveTo(0, Math.round(at) + 0.5);
        ctx.lineTo(mediaSize.width, Math.round(at) + 0.5);
        ctx.stroke();
      }
      ctx.restore();
      for (const fill of fills) this.fill(ctx, fill);
      if (tags.length > 0) this.name(ctx, tags);
    });
  }

  /** Writes each level's name at the start of its period, or at the edge when that is off screen. */
  private name(ctx: CanvasRenderingContext2D, tags: readonly Tag[]): void {
    const scale = this.chart.timeScale();
    const range = scale.getVisibleLogicalRange();
    if (range === null) return;
    const first = Math.max(0, Math.ceil(range.from));
    ctx.font = '10px "IBM Plex Sans", sans-serif';
    ctx.textBaseline = 'bottom';
    for (const { series, text, color } of tags) {
      const { values } = series;
      const last = Math.min(values.length - 1, Math.floor(range.to));
      ctx.fillStyle = color;
      let clear = -Infinity;
      for (let i = first; i <= last; i += 1) {
        const value = values[i];
        if (value === undefined || Number.isNaN(value) || (i > first && Object.is(value, values[i - 1]))) continue;
        const x = scale.logicalToCoordinate(i as Logical);
        const y = this.series.priceToCoordinate(value);
        // Short periods on a zoomed-out chart: only as many names as fit.
        if (x === null || y === null || x < clear) continue;
        ctx.fillText(text, x + 2, y - 2);
        clear = x + 24;
      }
    }
  }

  /** The area between two outputs over the bars on screen, split where one crosses the other. */
  private fill(ctx: CanvasRenderingContext2D, { a, b, color, signed }: Fill): void {
    const scale = this.chart.timeScale();
    const range = scale.getVisibleLogicalRange();
    if (range === null) return;
    const from = Math.max(0, Math.floor(range.from) - 1 - a.offset);
    const to = Math.min(a.values.length - 1, Math.ceil(range.to) + 1 - a.offset);
    const upper: [number, number][] = [];
    const lower: [number, number][] = [];
    let side = 0;
    const flush = () => {
      if (upper.length > 1) {
        ctx.fillStyle = signed ? alpha(side >= 0 ? PALETTE.up : PALETTE.down, 0.13) : alpha(color, 0.06);
        ctx.beginPath();
        upper.forEach(([x, at], i) => (i === 0 ? ctx.moveTo(x, at) : ctx.lineTo(x, at)));
        for (let i = lower.length - 1; i >= 0; i -= 1) ctx.lineTo(...(lower[i] ?? [0, 0]));
        ctx.closePath();
        ctx.fill();
      }
      upper.length = 0;
      lower.length = 0;
    };
    let before: { x: number; ya: number; yb: number } | null = null;
    for (let i = from; i <= to; i += 1) {
      const [va, vb] = [a.values[i], b.values[i]];
      const x = scale.logicalToCoordinate((i + a.offset) as Logical);
      const ya = va === undefined || Number.isNaN(va) ? null : this.series.priceToCoordinate(va);
      const yb = vb === undefined || Number.isNaN(vb) ? null : this.series.priceToCoordinate(vb);
      if (x === null || ya === null || yb === null) {
        flush();
        before = null;
        continue;
      }
      // Larger prices have smaller pixels.
      const next = Math.sign(yb - ya);
      if (signed && before !== null && next !== 0 && side !== 0 && next !== side) {
        const gap = before.yb - before.ya;
        const t = gap / (gap - (yb - ya));
        const cross: [number, number] = [before.x + (x - before.x) * t, before.ya + (ya - before.ya) * t];
        upper.push(cross);
        lower.push(cross);
        flush();
        upper.push(cross);
        lower.push(cross);
      }
      if (next !== 0) side = next;
      upper.push([x, ya]);
      lower.push([x, yb]);
      before = { x, ya, yb };
    }
    flush();
  }
}
