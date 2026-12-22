/**
 * The session layer of a chart pane: background shading of each session window (behind the
 * candles), and in front of them each session's volume profile (a histogram anchored at the
 * session's open, its point of control and value area marked) and initial balance range.
 */

import { PluginBase } from '@tradingview/lwc-toolkit/plugin-base';
import type { IPrimitivePaneRenderer, IPrimitivePaneView, Logical, PrimitivePaneViewZOrder } from 'lightweight-charts';

import type { TimeIndex } from '../drawings/model.ts';
import { CANVAS_SANS } from '../ui/palette.ts';
import { EMPTY_SCENE, type SessionScene } from './model.ts';

type Target = Parameters<IPrimitivePaneRenderer['draw']>[0];

const alpha = (hex: string, a: number) => {
  const n = Number.parseInt(hex.slice(1, 7), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
};

export class SessionLayer extends PluginBase {
  private scene: SessionScene = EMPTY_SCENE;
  private index: TimeIndex | null = null;
  private readonly back: IPrimitivePaneView;
  private readonly front: IPrimitivePaneView;

  constructor() {
    super();
    const shading: IPrimitivePaneRenderer = { draw: (target) => this.drawShading(target) };
    const boxes: IPrimitivePaneRenderer = { draw: (target) => this.drawBoxes(target) };
    this.back = { zOrder: (): PrimitivePaneViewZOrder => 'bottom', renderer: () => shading };
    this.front = { zOrder: (): PrimitivePaneViewZOrder => 'normal', renderer: () => boxes };
  }

  setScene(scene: SessionScene, index: TimeIndex | null): void {
    this.scene = scene;
    this.index = index;
    this.requestUpdate();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.back, this.front];
  }

  /** Left edge of the bar holding `time` (bars are centred on their logical index). */
  private x(time: number): number | null {
    const logical = this.index?.toLogical(time);
    if (logical === null || logical === undefined) return null;
    const x = this.chart.timeScale().logicalToCoordinate(logical as Logical);
    return x === null ? null : x - this.chart.timeScale().options().barSpacing / 2;
  }

  private drawShading(target: Target): void {
    if (this.scene.shading.length === 0) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      // Names sit at the foot of the pane: the chart's legend has the top.
      ctx.font = `10px ${CANVAS_SANS}`;
      ctx.textBaseline = 'bottom';
      ctx.textAlign = 'left';
      for (const w of this.scene.shading) {
        const left = this.x(w.start);
        const right = this.x(w.end);
        if (left === null || right === null || right < 0 || left > mediaSize.width) continue;
        ctx.fillStyle = alpha(w.color, 0.1);
        ctx.fillRect(left, 0, right - left, mediaSize.height);
        ctx.fillStyle = alpha(w.color, 0.75);
        ctx.fillRect(left, 0, Math.max(1, right - left), 2);
        if (right - left > 40) ctx.fillText(w.label, Math.max(left, 0) + 4, mediaSize.height - 4);
      }
    });
  }

  private drawBoxes(target: Target): void {
    const { profiles, ib } = this.scene;
    if (profiles.length === 0 && ib.length === 0) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      for (const p of profiles) {
        const left = this.x(p.start);
        const right = this.x(p.end);
        const yTop = this.series.priceToCoordinate(p.top);
        const yBottom = this.series.priceToCoordinate(p.bottom);
        if (left === null || right === null || yTop === null || yBottom === null || right < 0 || left > mediaSize.width) continue;
        const max = Math.max(...p.rows);
        if (!(max > 0)) continue;
        const width = (right - left) * 0.35;
        const rowH = (yBottom - yTop) / p.rows.length;
        p.rows.forEach((v, r) => {
          const y = yBottom - (r + 1) * rowH;
          const inValue = r >= p.valueAreaLowRow && r <= p.valueAreaHighRow;
          ctx.fillStyle = r === p.pocRow ? 'rgba(255, 213, 79, 0.6)' : alpha(p.color, inValue ? 0.32 : 0.16);
          ctx.fillRect(left, y + 0.5, (v / max) * width, Math.max(1, rowH - 1));
        });
        const pocY = yBottom - (p.pocRow + 0.5) * rowH;
        ctx.strokeStyle = 'rgba(255, 213, 79, 0.8)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(left, Math.round(pocY) + 0.5);
        ctx.lineTo(right, Math.round(pocY) + 0.5);
        ctx.stroke();
      }
      ctx.setLineDash([5, 3]);
      ctx.font = `10px ${CANVAS_SANS}`;
      ctx.textBaseline = 'bottom';
      for (const box of ib) {
        const left = this.x(box.start);
        const right = this.x(box.end);
        const ibRight = this.x(box.ibEnd);
        const yHigh = this.series.priceToCoordinate(box.high);
        const yLow = this.series.priceToCoordinate(box.low);
        if (left === null || right === null || ibRight === null || yHigh === null || yLow === null) continue;
        ctx.fillStyle = 'rgba(206, 147, 216, 0.08)';
        ctx.fillRect(left, yHigh, ibRight - left, yLow - yHigh);
        ctx.strokeStyle = 'rgba(206, 147, 216, 0.85)';
        for (const y of [yHigh, yLow]) {
          ctx.beginPath();
          ctx.moveTo(left, Math.round(y) + 0.5);
          ctx.lineTo(right, Math.round(y) + 0.5);
          ctx.stroke();
        }
        ctx.fillStyle = 'rgba(206, 147, 216, 0.95)';
        ctx.fillText('IB', left + 2, yHigh - 1);
      }
      ctx.setLineDash([]);
    });
  }
}
