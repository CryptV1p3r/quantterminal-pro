/**
 * Order flow overlays on the footprint series: stacked imbalance zones (from their bar until
 * price trades back through them, or to the right edge while they hold) behind the candles, and
 * the composite volume profile of the loaded tape on the right edge with its point of control,
 * value area high and value area low drawn across the chart. Their names and prices sit on the
 * price axis as opaque badges, so no label is ever painted over the footprint bars.
 */

import { PluginBase } from '@tradingview/lwc-toolkit/plugin-base';
import type { ImbalanceZone, PriceProfile } from '@quantterminal/quant-wasm';
import type { IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesPrimitiveAxisView, PrimitivePaneViewZOrder, Time, UTCTimestamp } from 'lightweight-charts';

import { priceFormatter } from '../chart/priceFormat.ts';
import { alpha, PALETTE } from '../ui/palette.ts';

type Target = Parameters<IPrimitivePaneRenderer['draw']>[0];

export interface OverlayScene {
  zones: readonly ImbalanceZone[];
  profile: PriceProfile | null;
  tickSize: number;
  rowSize: number;
  showZones: boolean;
  showProfile: boolean;
}

const POC_COLOUR = PALETTE.warn;
const VALUE_AREA_COLOUR = PALETTE.muted;

interface Level {
  price: number;
  name: string;
  colour: string;
  dash: number[];
}

/** The profile's levels; a thin profile can put a value-area edge on the POC row, named once. */
export function profileLevels(p: PriceProfile | null): Level[] {
  if (p === null || p.poc === null) return [];
  const names = ['POC'];
  if (p.value_area_high === p.poc) names.push('VAH');
  if (p.value_area_low === p.poc) names.push('VAL');
  const levels: Level[] = [{ price: p.poc, name: names.join(' '), colour: POC_COLOUR, dash: [] }];
  if (p.value_area_high !== null && p.value_area_high !== p.poc) levels.push({ price: p.value_area_high, name: 'VAH', colour: VALUE_AREA_COLOUR, dash: [4, 3] });
  if (p.value_area_low !== null && p.value_area_low !== p.poc) levels.push({ price: p.value_area_low, name: 'VAL', colour: VALUE_AREA_COLOUR, dash: [4, 3] });
  return levels;
}

/** Decimals a tick size quotes in (0.5 → 1, 0.01 → 2, 10 → 0). */
function tickDecimals(tick: number): number {
  const text = String(tick);
  const dot = text.indexOf('.');
  return dot < 0 || text.includes('e') ? 0 : text.length - dot - 1;
}

const EMPTY: OverlayScene = { zones: [], profile: null, tickSize: 1, rowSize: 1, showZones: true, showProfile: true };

export class OrderflowOverlay extends PluginBase {
  private scene: OverlayScene = EMPTY;
  private readonly back: IPrimitivePaneView;
  private readonly front: IPrimitivePaneView;
  private axisViews: ISeriesPrimitiveAxisView[] = [];

  constructor() {
    super();
    const zones: IPrimitivePaneRenderer = { draw: (target) => this.drawZones(target) };
    const profile: IPrimitivePaneRenderer = { draw: (target) => this.drawProfile(target) };
    this.back = { zOrder: (): PrimitivePaneViewZOrder => 'bottom', renderer: () => zones };
    this.front = { zOrder: (): PrimitivePaneViewZOrder => 'top', renderer: () => profile };
  }

  setScene(scene: OverlayScene): void {
    this.scene = scene;
    const format = priceFormatter(tickDecimals(scene.tickSize));
    const levels = scene.showProfile ? profileLevels(scene.profile) : [];
    this.axisViews = levels.map((level) => ({
      coordinate: () => this.series.priceToCoordinate(level.price) ?? -1000,
      text: () => `${level.name} ${format(level.price)}`,
      textColor: () => PALETTE.canvas,
      backColor: () => level.colour,
      visible: () => this.series.priceToCoordinate(level.price) !== null,
      tickVisible: () => true,
    }));
    this.requestUpdate();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.back, this.front];
  }

  /** POC, VAH and VAL badges on the price axis (opaque, never over the bars). */
  priceAxisViews(): readonly ISeriesPrimitiveAxisView[] {
    return this.axisViews;
  }

  private x(ms: number): number | null {
    return this.chart.timeScale().timeToCoordinate((ms / 1000) as UTCTimestamp as Time);
  }

  private drawZones(target: Target): void {
    const s = this.scene;
    if (!s.showZones || s.zones.length === 0) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const spacing = this.chart.timeScale().options().barSpacing;
      for (const zone of s.zones) {
        const from = this.x(zone.ts_open_ms);
        if (from === null) continue;
        const to = zone.mitigated_ts_ms === null ? mediaSize.width : this.x(zone.mitigated_ts_ms);
        const top = this.series.priceToCoordinate(zone.high + s.rowSize - s.tickSize / 2);
        const bottom = this.series.priceToCoordinate(zone.low - s.tickSize / 2);
        if (to === null || top === null || bottom === null) continue;
        const left = from - spacing / 2;
        const buy = zone.side === 'buy';
        ctx.fillStyle = buy ? alpha(PALETTE.up, 0.12) : alpha(PALETTE.down, 0.12);
        ctx.fillRect(left, top, Math.max(2, to - left), bottom - top);
        ctx.fillStyle = buy ? alpha(PALETTE.up, 0.8) : alpha(PALETTE.down, 0.8);
        ctx.fillRect(left, buy ? bottom - 1 : top, Math.max(2, to - left), 1);
      }
    });
  }

  private drawProfile(target: Target): void {
    const s = this.scene;
    const p = s.profile;
    if (!s.showProfile || p === null || p.prices.length === 0) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const maxRow = Math.max(...p.prices.map((_, j) => (p.bid[j] ?? 0) + (p.ask[j] ?? 0)));
      if (!(maxRow > 0)) return;
      const widthMax = Math.min(140, mediaSize.width * 0.22);
      const right = mediaSize.width - 2;
      for (let j = 0; j < p.prices.length; j++) {
        const price = p.prices[j] ?? 0;
        const top = this.series.priceToCoordinate(price + s.rowSize - s.tickSize / 2);
        const bottom = this.series.priceToCoordinate(price - s.tickSize / 2);
        if (top === null || bottom === null) continue;
        const bid = p.bid[j] ?? 0;
        const ask = p.ask[j] ?? 0;
        const total = ((bid + ask) / maxRow) * widthMax;
        const inValue = p.value_area_low !== null && p.value_area_high !== null && price >= p.value_area_low - 1e-9 && price <= p.value_area_high + 1e-9;
        const strength = inValue ? 0.55 : 0.28;
        const h = Math.max(1, bottom - top - 0.5);
        const sellWidth = (bid / maxRow) * widthMax;
        ctx.fillStyle = alpha(PALETTE.down, strength);
        ctx.fillRect(right - total, top, sellWidth, h);
        ctx.fillStyle = alpha(PALETTE.up, strength);
        ctx.fillRect(right - total + sellWidth, top, total - sellWidth, h);
      }
      // The levels run across the chart as thin lines; their names are badges on the price axis.
      for (const level of profileLevels(p)) {
        const y = this.series.priceToCoordinate(level.price);
        if (y === null) continue;
        ctx.setLineDash(level.dash);
        ctx.strokeStyle = level.colour;
        ctx.globalAlpha = 0.85;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, Math.round(y) + 0.5);
        ctx.lineTo(mediaSize.width, Math.round(y) + 0.5);
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.setLineDash([]);
      }
    });
  }
}
