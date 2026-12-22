/**
 * The multiplayer layer of a chart pane: other people's crosshairs (a dashed cross in their
 * color with their name) and comment pins. Everything is anchored to a bar time and a price and
 * placed again on every paint, so a pin stays on its exact `(price, timestamp)` point through
 * zooming, scrolling and price-scale changes.
 */

import { PluginBase } from '@tradingview/lwc-toolkit/plugin-base';
import type { IPrimitivePaneRenderer, IPrimitivePaneView, Logical, PrimitivePaneViewZOrder } from 'lightweight-charts';

import type { Point, TimeIndex } from '../drawings/model.ts';
import { CANVAS_SANS, PALETTE } from '../ui/palette.ts';

export interface RemoteCursor {
  id: string;
  name: string;
  color: string;
  time: number;
  price: number;
}

export interface CommentPin {
  id: string;
  time: number;
  price: number;
  /** Shown in the pin (its number in the thread list). */
  label: string;
  resolved: boolean;
  selected: boolean;
}

export interface CollabScene {
  cursors: readonly RemoteCursor[];
  pins: readonly CommentPin[];
}

export const EMPTY_COLLAB_SCENE: CollabScene = { cursors: [], pins: [] };

/** A pin in pixels. */
export interface PlacedPin {
  id: string;
  x: number;
  y: number;
}

type CanvasRenderingTarget2D = Parameters<IPrimitivePaneRenderer['draw']>[0];

const PIN_RADIUS = 9;
const FONT = `11px ${CANVAS_SANS}`;

export class CollabLayer extends PluginBase {
  private scene: CollabScene = EMPTY_COLLAB_SCENE;
  private index: TimeIndex | null = null;
  private readonly view: IPrimitivePaneView;
  /** Called after each paint with where the pins landed (the pane exposes it for tests). */
  onPlaced: ((pins: PlacedPin[], cursors: number) => void) | null = null;

  constructor() {
    super();
    const renderer: IPrimitivePaneRenderer = { draw: (target) => this.draw(target) };
    this.view = { zOrder: (): PrimitivePaneViewZOrder => 'top', renderer: () => renderer };
  }

  setScene(scene: CollabScene, index: TimeIndex | null): void {
    this.scene = scene;
    this.index = index;
    this.requestUpdate();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.view];
  }

  private at(time: number, price: number): Point | null {
    const logical = this.index?.toLogical(time);
    if (logical === null || logical === undefined) return null;
    const x = this.chart.timeScale().logicalToCoordinate(logical as Logical);
    const y = this.series.priceToCoordinate(price);
    return x === null || y === null ? null : { x, y };
  }

  /** Every pin in pixels. */
  placePins(): PlacedPin[] {
    const out: PlacedPin[] = [];
    for (const pin of this.scene.pins) {
      const p = this.at(pin.time, pin.price);
      if (p !== null) out.push({ id: pin.id, x: p.x, y: p.y });
    }
    return out;
  }

  /** The pin under a pixel position. */
  pinAt(p: Point): string | null {
    for (const pin of this.placePins().reverse()) if (Math.hypot(pin.x - p.x, pin.y - PIN_RADIUS - 4 - p.y) <= PIN_RADIUS + 2) return pin.id;
    return null;
  }

  private draw(target: CanvasRenderingTarget2D): void {
    const pins = this.placePins();
    let cursors = 0;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.save();
      ctx.font = FONT;
      for (const cursor of this.scene.cursors) {
        const p = this.at(cursor.time, cursor.price);
        if (p === null || p.x < 0 || p.x > mediaSize.width || p.y < 0 || p.y > mediaSize.height) continue;
        cursors += 1;
        ctx.strokeStyle = cursor.color;
        ctx.globalAlpha = 0.7;
        ctx.setLineDash([4, 4]);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(p.x, 0);
        ctx.lineTo(p.x, mediaSize.height);
        ctx.moveTo(0, p.y);
        ctx.lineTo(mediaSize.width, p.y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        // The pointer itself and a name tag.
        ctx.fillStyle = cursor.color;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x + 11, p.y + 4);
        ctx.lineTo(p.x + 4, p.y + 11);
        ctx.closePath();
        ctx.fill();
        const width = ctx.measureText(cursor.name).width + 8;
        ctx.fillRect(p.x + 10, p.y + 10, width, 16);
        ctx.fillStyle = PALETTE.panel;
        ctx.textBaseline = 'middle';
        ctx.fillText(cursor.name, p.x + 14, p.y + 18);
      }
      for (const placed of pins) {
        const pin = this.scene.pins.find((x) => x.id === placed.id);
        if (pin === undefined) continue;
        const cy = placed.y - PIN_RADIUS - 4;
        ctx.strokeStyle = pin.selected ? PALETTE.ink : pin.resolved ? PALETTE.faint : PALETTE.warn;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(placed.x, placed.y);
        ctx.lineTo(placed.x, cy + PIN_RADIUS);
        ctx.stroke();
        ctx.fillStyle = pin.resolved ? PALETTE.raised : pin.selected ? PALETTE.ink : PALETTE.warn;
        ctx.beginPath();
        ctx.arc(placed.x, cy, PIN_RADIUS, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = pin.resolved ? PALETTE.muted : PALETTE.panel;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(pin.label, placed.x, cy + 0.5);
        ctx.textAlign = 'start';
        ctx.fillStyle = pin.selected ? PALETTE.ink : PALETTE.warn;
        ctx.fillRect(placed.x - 2, placed.y - 2, 4, 4);
      }
      ctx.restore();
    });
    this.onPlaced?.(pins, cursors);
  }
}
