/**
 * Order flow overlays on the footprint series: stacked imbalance zones (from their bar until
 * price trades back through them, or to the right edge while they hold) behind the candles, and
 * the composite volume profile of the loaded tape on the right edge with its point of control,
 * value area high and value area low drawn across the chart.
 */

import { PluginBase } from '@tradingview/lwc-toolkit/plugin-base';
import type { ImbalanceZone, PriceProfile } from '@quantterminal/quant-wasm';
import type { IPrimitivePaneRenderer, IPrimitivePaneView, PrimitivePaneViewZOrder, Time, UTCTimestamp } from 'lightweight-charts';

type Target = Parameters<IPrimitivePaneRenderer['draw']>[0];

export interface OverlayScene {
  zones: readonly ImbalanceZone[];
  profile: PriceProfile | null;
  tickSize: number;
  rowSize: number;
  showZones: boolean;
  showProfile: boolean;
}

const EMPTY: OverlayScene = { zones: [], profile: null, tickSize: 1, rowSize: 1, showZones: true, showProfile: true };

export class OrderflowOverlay extends PluginBase {
  private scene: OverlayScene = EMPTY;
  private readonly back: IPrimitivePaneView;
  private readonly front: IPrimitivePaneView;

  constructor() {
    super();
    const zones: IPrimitivePaneRenderer = { draw: (target) => this.drawZones(target) };
    const profile: IPrimitivePaneRenderer = { draw: (target) => this.drawProfile(target) };
    this.back = { zOrder: (): PrimitivePaneViewZOrder => 'bottom', renderer: () => zones };
    this.front = { zOrder: (): PrimitivePaneViewZOrder => 'top', renderer: () => profile };
  }

  setScene(scene: OverlayScene): void {
    this.scene = scene;
    this.requestUpdate();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.back, this.front];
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
        ctx.fillStyle = buy ? 'rgba(0, 230, 118, 0.13)' : 'rgba(255, 82, 82, 0.13)';
        ctx.fillRect(left, top, Math.max(2, to - left), bottom - top);
        ctx.fillStyle = buy ? 'rgba(0, 230, 118, 0.8)' : 'rgba(255, 82, 82, 0.8)';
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
        const alpha = inValue ? 0.55 : 0.28;
        const h = Math.max(1, bottom - top - 0.5);
        const sellWidth = (bid / maxRow) * widthMax;
        ctx.fillStyle = `rgba(239, 83, 80, ${alpha})`;
        ctx.fillRect(right - total, top, sellWidth, h);
        ctx.fillStyle = `rgba(38, 166, 154, ${alpha})`;
        ctx.fillRect(right - total + sellWidth, top, total - sellWidth, h);
      }
      const level = (price: number | null, colour: string, label: string, dash: number[]) => {
        if (price === null) return;
        const y = this.series.priceToCoordinate(price);
        if (y === null) return;
        ctx.setLineDash(dash);
        ctx.strokeStyle = colour;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, Math.round(y) + 0.5);
        ctx.lineTo(mediaSize.width, Math.round(y) + 0.5);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.font = '10px "IBM Plex Sans", ui-sans-serif, system-ui, sans-serif';
        ctx.fillStyle = colour;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillText(label, 4, y - 2);
      };
      // A thin profile can put the value-area edges on the POC row: name the shared level once
      // instead of printing two labels over each other.
      const pocNames = ['POC'];
      if (p.poc !== null && p.value_area_high === p.poc) pocNames.push('VAH');
      if (p.poc !== null && p.value_area_low === p.poc) pocNames.push('VAL');
      level(p.poc, '#ffd54f', `${pocNames.join(' · ')} ${p.poc}`, []);
      if (p.value_area_high !== p.poc) level(p.value_area_high, '#90caf9', `VAH ${p.value_area_high}`, [4, 3]);
      if (p.value_area_low !== p.poc) level(p.value_area_low, '#90caf9', `VAL ${p.value_area_low}`, [4, 3]);
    });
  }
}
