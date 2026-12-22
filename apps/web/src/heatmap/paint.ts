/** Draws a laid out heatmap: tiles with logo, ticker and figure as far as each has room, and the names of the groups. */

import type { Rect } from './treemap.ts';
import { CANVAS_SANS } from '../ui/palette.ts';
import { groupOnScreen, tileOnScreen, type Camera, type PlacedGroup } from './layout.ts';
import type { Logos } from './logos.ts';
import type { Tile } from './model.ts';
import { heatColor, stepOf, type Steps } from './scale.ts';

export interface MapLook {
  steps: Steps;
  logos: boolean;
  /** The figure under the ticker. */
  figures: boolean;
}

export interface MapScene extends MapLook {
  groups: readonly PlacedGroup[];
  camera: Camera;
  width: number;
  height: number;
  /** Device pixels per CSS pixel. */
  ratio: number;
  hovered: string | null;
  selected: string | null;
  /** Only tiles of this colour step stand out. */
  step: number | null;
}

export const MAP_COLORS = { ground: '#000000', text: '#ffffff', header: '#d6d6d6', muted: '#8f8f8f' } as const;

export function formatFigure(value: number | null): string {
  if (value === null) return '—';
  const percent = Math.abs(value * 100);
  const text = percent.toFixed(percent >= 100 ? 0 : percent >= 10 ? 1 : 2);
  return `${Number(text) === 0 ? '' : value > 0 ? '+' : '−'}${text}%`;
}

const font = (px: number, weight: number) => `${weight} ${px}px ${CANVAS_SANS}`;

/** Widths of texts at 100 px, which scale with the type size. */
const widths = new Map<string, number>();
function widthOf(ctx: CanvasRenderingContext2D, text: string, px: number, weight: number): number {
  const key = `${weight}|${text}`;
  let at100 = widths.get(key);
  if (at100 === undefined) {
    ctx.font = font(100, weight);
    at100 = ctx.measureText(text).width;
    if (widths.size > 20_000) widths.clear();
    widths.set(key, at100);
  }
  return (at100 * px) / 100;
}

/** Widths measured before the type arrived are wrong ones. */
export const forgetWidths = (): void => widths.clear();

function clip(ctx: CanvasRenderingContext2D, text: string, px: number, weight: number, room: number): string {
  if (widthOf(ctx, text, px, weight) <= room) return text;
  let end = text.length - 1;
  while (end > 1 && widthOf(ctx, `${text.slice(0, end).trimEnd()}…`, px, weight) > room) end -= 1;
  return end <= 1 ? '' : `${text.slice(0, end).trimEnd()}…`;
}

const LABEL = 600;
const FIGURE = 500;

/** What a tile shows and how large, from the room it has. */
export function contentOf(w: number, h: number, labelWidth: number, figureWidth: number, hasLogo: boolean, figures: boolean): { logo: number; label: number; figure: number } {
  // Type grows with the tile; widths are given per pixel of type.
  const wanted = Math.min(28, w / 5.4, h / 6.6);
  const fits = (px: number, width: number) => width * px <= w - 6;
  const lines = figures ? 2.35 : 1.2;
  for (const px of [wanted, 11, 10]) {
    if (px > wanted + 0.01 && px > 11) continue;
    if (px < 10 || !fits(px, labelWidth) || (figures && !fits(px * 0.92, figureWidth))) continue;
    const logo = hasLogo ? Math.min(84, px * 2.7, h - lines * px - px * 0.5 - 8, w - 10) : 0;
    if (logo >= 15) return { logo, label: px, figure: figures ? px * 0.92 : 0 };
    if (!hasLogo && h >= lines * px + 4) return { logo: 0, label: px, figure: figures ? px * 0.92 : 0 };
  }
  // Too low or too narrow for all of it: the logo over the ticker, then one of the two.
  const small = 10;
  if (hasLogo && h >= 36 && fits(small, labelWidth)) return { logo: Math.min(24, h - small * 1.2 - 8), label: small, figure: 0 };
  if (hasLogo && Math.min(w, h) >= 15) return { logo: Math.min(26, Math.min(w, h) * 0.66), label: 0, figure: 0 };
  if (!hasLogo && h >= 13 && fits(9.5, labelWidth)) return { logo: 0, label: 9.5, figure: 0 };
  return { logo: 0, label: 0, figure: 0 };
}

function paintTile(ctx: CanvasRenderingContext2D, scene: MapScene, logos: Logos, tile: Tile, r: Rect): void {
  ctx.fillStyle = heatColor(tile.value, scene.steps);
  ctx.fillRect(r.x, r.y, r.w, r.h);
  if (r.w < 13 || r.h < 12) return;
  const figureText = formatFigure(tile.value);
  // Which size of picture to ask for is only known after the layout: a first guess decides whether there is one at all.
  const sizeGuess = Math.min(84, r.w / 2, r.h / 2.4);
  const picture = scene.logos ? logos.get(tile.image, tile.instrument, sizeGuess * scene.ratio) : null;
  const content = contentOf(r.w, r.h, widthOf(ctx, tile.label, 1, LABEL), widthOf(ctx, figureText, 1, FIGURE), picture !== null, scene.figures);
  const gap = content.logo > 0 && content.label > 0 ? content.label * 0.38 : 0;
  const labelHeight = content.label * 1.2;
  const total = content.logo + gap + labelHeight + (content.figure > 0 ? content.figure * 1.25 : 0);
  let y = r.y + (r.h - total) / 2;
  const middle = r.x + r.w / 2;
  if (content.logo > 0 && picture !== null) {
    ctx.drawImage(picture, middle - content.logo / 2, y, content.logo, content.logo);
    y += content.logo + gap;
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = MAP_COLORS.text;
  if (content.label > 0) {
    ctx.font = font(content.label, LABEL);
    ctx.fillText(tile.label, middle, y + labelHeight / 2);
    y += labelHeight;
  }
  if (content.figure > 0) {
    ctx.font = font(content.figure, FIGURE);
    ctx.fillText(figureText, middle, y + (content.figure * 1.25) / 2);
  }
}

function frame(ctx: CanvasRenderingContext2D, r: Rect, width: number): void {
  ctx.strokeStyle = MAP_COLORS.text;
  ctx.lineWidth = width;
  ctx.strokeRect(r.x + width / 2, r.y + width / 2, r.w - width, r.h - width);
}

/** Paints the whole scene in CSS pixels; the caller has scaled the context to the device. */
export function paintMap(ctx: CanvasRenderingContext2D, scene: MapScene, logos: Logos): void {
  const { width, height, camera } = scene;
  ctx.fillStyle = MAP_COLORS.ground;
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingQuality = 'high';
  const framed: { rect: Rect; width: number }[] = [];
  for (const group of scene.groups) {
    const { header, inner } = groupOnScreen(group, camera);
    if (header.x > width || header.y > height || header.x + header.w < 0 || inner.y + inner.h < 0) continue;
    if (header.h > 0) paintHeader(ctx, group, header);
    for (const { tile, at } of group.tiles) {
      const r = tileOnScreen(at, inner);
      if (r.x > width || r.y > height || r.x + r.w < 0 || r.y + r.h < 0) continue;
      const faded = scene.step !== null && (tile.value === null || stepOf(tile.value, scene.steps) !== scene.step);
      if (faded) ctx.globalAlpha = 0.16;
      paintTile(ctx, scene, logos, tile, r);
      ctx.globalAlpha = 1;
      if (tile.id === scene.selected) framed.push({ rect: r, width: 2 });
      else if (tile.id === scene.hovered) framed.push({ rect: r, width: 1 });
    }
  }
  for (const f of framed) frame(ctx, f.rect, f.width);
}

const HEADER_PX = 13;

function paintHeader(ctx: CanvasRenderingContext2D, group: PlacedGroup, r: Rect): void {
  const middle = r.y + r.h / 2 + 1;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  const average = formatFigure(group.average);
  const averageWidth = widthOf(ctx, average, 12, 400);
  const nameWidth = widthOf(ctx, group.label, HEADER_PX, 500);
  // The figure is left out where it would cost letters of the name.
  const withAverage = group.average !== null && nameWidth + averageWidth + 26 <= r.w;
  const name = clip(ctx, group.label, HEADER_PX, 500, r.w - 14);
  if (name === '') return;
  ctx.font = font(HEADER_PX, 500);
  ctx.fillStyle = MAP_COLORS.header;
  ctx.fillText(name, r.x + 2, middle);
  const end = r.x + 2 + widthOf(ctx, name, HEADER_PX, 500);
  // A small chevron: the name opens the group.
  ctx.strokeStyle = MAP_COLORS.muted;
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  ctx.moveTo(end + 5, middle - 3.5);
  ctx.lineTo(end + 8.5, middle);
  ctx.lineTo(end + 5, middle + 3.5);
  ctx.stroke();
  if (withAverage) {
    ctx.font = font(12, 400);
    ctx.textAlign = 'right';
    ctx.fillStyle = MAP_COLORS.muted;
    ctx.fillText(average, r.x + r.w - 2, middle);
  }
}
