/**
 * Labels the chart puts on its price scale beside the newest price: the time left in the forming
 * bar, and the highest and lowest price on screen with a line to each.
 */

import { PluginBase } from '@tradingview/lwc-toolkit/plugin-base';
import type { IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesPrimitiveAxisView } from 'lightweight-charts';

import { alpha, CANVAS_SANS, inkOn, PALETTE } from '../ui/palette.ts';

export interface ScaleLabelScene {
  countdown: { price: number; text: string; color: string } | null;
  high: number | null;
  low: number | null;
  format: (price: number) => string;
  /** Type size on the scales of the chart. */
  size: number;
}

const EMPTY: ScaleLabelScene = { countdown: null, high: null, low: null, format: String, size: 12 };

/** `4:09` or `1:04:09`: the time until `closesAt`, or `null` once it has passed. */
export function countdownText(closesAt: number, now: number): string | null {
  const left = Math.ceil((closesAt - now) / 1000);
  if (left <= 0) return null;
  const two = (n: number) => String(n).padStart(2, '0');
  const [days, hours, minutes, seconds] = [Math.floor(left / 86_400), Math.floor(left / 3600) % 24, Math.floor(left / 60) % 60, left % 60];
  if (days > 0) return `${days}d ${hours}h`;
  return hours > 0 ? `${hours}:${two(minutes)}:${two(seconds)}` : `${minutes}:${two(seconds)}`;
}

/** From the middle of the price's label to that of the label touching it below: with type of 12 px the library makes the first 17 px high, and one of a primitive 4 px more. */
export const labelBelow = (size: number): number => Math.round((size * 17) / 12 + 2);
const HAIR_SPACE = '\u200a';

let measuring: CanvasRenderingContext2D | null = null;
const textWidth = (size: number) => (text: string): number => {
  measuring ??= document.createElement('canvas').getContext('2d');
  if (measuring === null) return 0;
  measuring.font = `${size}px ${CANVAS_SANS}`;
  return measuring.measureText(text).width;
};

/** `text` filled up with thin spaces to the width of `like`: the library makes a label as wide as its text. */
export function widened(text: string, like: string, measure: (text: string) => number): string {
  const missing = measure(like) - measure(text);
  const space = measure(HAIR_SPACE);
  return missing > 0 && space > 0 ? text + HAIR_SPACE.repeat(Math.round(missing / space)) : text;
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
    const { countdown, high, low, format, size } = this.scene;
    const label = (price: number, text: string, back: string, ink: string, down = 0): ISeriesPrimitiveAxisView => ({
      coordinate: () => (this.series.priceToCoordinate(price) ?? -100 - down) + down,
      text: () => text,
      textColor: () => ink,
      backColor: () => back,
      tickVisible: () => false,
    });
    return [
      // The label below the newest price, of the same width, so that the two read as one.
      ...(countdown === null ? [] : [label(countdown.price, widened(countdown.text, format(countdown.price), textWidth(size)), countdown.color, inkOn(countdown.color), labelBelow(size))]),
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
