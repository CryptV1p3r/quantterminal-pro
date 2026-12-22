/** What the rest of the workstation can ask of a chart pane, and what a pane reports back. */

import type { Anchor, Drawing } from '../drawings/model.ts';

/** Commands of a mounted pane. */
export interface ChartHandle {
  /** The newest bars at the default width, with the price scale fitting itself. */
  resetView(): void;
  toNewest(): void;
  setAutoScale(on: boolean): void;
  scrollBy(bars: number): void;
  /** How many bars fit on screen. */
  visibleBars(): number;
  /** Shows `factor` times as much history (0.8 zooms in). */
  zoomBy(factor: number): void;
  /** Centres the chart on a time. */
  goTo(time: number): void;
  /** Brings a span of time to the middle, zooming out only when it does not fit. */
  show(from: number, to: number): void;
  /** `drawing` moved by whole bars and pixels of price. */
  nudge(drawing: Drawing, bars: number, pixels: number): Drawing;
  /** Opens the text editor of a note or callout. */
  editText(id: string): void;
  /** The point of the price pane under the pointer. */
  pointed(): Anchor | null;
  /** The chart as it is on screen, without the legend. */
  screenshot(): HTMLCanvasElement | null;
}

/** What was under the pointer when a menu was asked for, at window position `x`, `y`. */
export type PaneMenu = { x: number; y: number } & (
  | { kind: 'chart'; price: number | null; time: number | null }
  | { kind: 'price'; price: number | null }
  | { kind: 'scale' }
  | { kind: 'time' }
  | { kind: 'drawing'; id: string }
  | { kind: 'indicator'; key: string }
  | { kind: 'alert'; id: string }
);
