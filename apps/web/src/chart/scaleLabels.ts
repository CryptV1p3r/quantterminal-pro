/**
 * Labels the chart puts on its price scale beside the newest price: the time left in the forming
 * bar, and the highest and lowest price on screen with a line to each.
 */

import { PluginBase } from '@tradingview/lwc-toolkit/plugin-base';
import type { IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesPrimitiveAxisView } from 'lightweight-charts';

import { alpha, PALETTE } from '../ui/palette.ts';

export interface ScaleLabelScene {
  countdown: { price: number; text: string; color: string } | null;
  high: number | null;
  low: number | null;
  format: (price: number) => string;
}

const EMPTY: ScaleLabelScene = { countdown: null, high: null, low: null, format: String };

/** `4:09` or `1:04:09`: the time until `closesAt`, or `null` once it has passed. */
export function countdownText(closesAt: number, now: number): string | null {
  const left = Math.ceil((closesAt - now) / 1000);
  if (left <= 0) return null;
  const two = (n: number) => String(n).padStart(2, '0');
  const [days, hours, minutes, seconds] = [Math.floor(left / 86_400), Math.floor(left / 3600) % 24, Math.floor(left / 60) % 60, left % 60];
  if (days > 0) return `${days}d ${hours}h`;
  return hours > 0 ? `${hours}:${two(minutes)}:${two(seconds)}` : `${minutes}:${two(seconds)}`;
}

export class ScaleLabels extends PluginBase {
  private scene: ScaleLabelScene = EMPTY;
  private readonly pane: IPrimitivePaneView;

  constructor() {
    super();
    const renderer: IPrimitivePaneRenderer = { draw: (target) => this.lines(target) };
    this.pane = { zOrder: () => 'bottom', renderer: () => renderer };
  }

  setScene(scene: Partial<ScaleLabelScene>): void {
    this.scene = { ...this.scene, ...scene };
    this.requestUpdate();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.pane];
  }

  priceAxisViews(): readonly ISeriesPrimitiveAxisView[] {
    const { countdown, high, low, format } = this.scene;
    const label = (price: number, text: string, back: string, ink: string): ISeriesPrimitiveAxisView => ({
      coordinate: () => this.series.priceToCoordinate(price) ?? -100,
      text: () => text,
      textColor: () => ink,
      backColor: () => back,
      tickVisible: () => false,
    });
    return [
      ...(countdown === null ? [] : [label(countdown.price, countdown.text, countdown.color, PALETTE.canvas)]),
      ...(high === null ? [] : [label(high, `High ${format(high)}`, PALETTE.edge, PALETTE.ink)]),
      ...(low === null ? [] : [label(low, `Low ${format(low)}`, PALETTE.edge, PALETTE.ink)]),
    ];
  }

  private lines(target: Parameters<IPrimitivePaneRenderer['draw']>[0]): void {
    const at = [this.scene.high, this.scene.low].flatMap((price) => (price === null ? [] : (this.series.priceToCoordinate(price) ?? [])));
    if (at.length === 0) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.strokeStyle = alpha(PALETTE.muted, 0.5);
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      for (const y of at) {
        ctx.beginPath();
        ctx.moveTo(0, Math.round(y) + 0.5);
        ctx.lineTo(mediaSize.width, Math.round(y) + 0.5);
        ctx.stroke();
      }
    });
  }
}
