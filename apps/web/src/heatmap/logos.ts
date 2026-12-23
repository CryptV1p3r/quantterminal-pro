/**
 * Round logos for the canvas: pictures CoinGecko gives with a quote, or a coin's icon from the
 * app's own sheet. A picture arrives after the map is drawn; `onReady` says that one more can be.
 */

import sheetUrl from '../coins/coins.webp';
import { pairIcon, SHEET_COLUMNS } from '../coins/pair.ts';
import type { Picture } from './model.ts';

/** Side of a small picture, and what of one is used: the rest is the frame its issuer drew around the logo. */
const SMALL_PX = 50;
const FRAMED = 0.68;
/** Coins are drawn to the edge already. */
const UNFRAMED = 0.98;
/** Drawn size of a cut logo; the largest tiles need no more. */
const CUT_PX = 176;

type Cut = HTMLCanvasElement | 'loading' | 'none';

function cut(source: CanvasImageSource, x: number, y: number, side: number, white: boolean): HTMLCanvasElement {
  const out = document.createElement('canvas');
  const size = Math.min(CUT_PX, Math.max(32, Math.round(side)));
  out.width = size;
  out.height = size;
  const ctx = out.getContext('2d');
  if (ctx !== null) {
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
    ctx.clip();
    if (white) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, size, size);
    }
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, x, y, side, side, 0, 0, size, size);
  }
  return out;
}

export class Logos {
  private readonly cuts = new Map<string, Cut>();
  private sheet: HTMLImageElement | null = null;
  private readonly listeners = new Set<() => void>();

  onReady(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private ready(): void {
    for (const listener of this.listeners) listener();
  }

  /** The logo to draw `px` device pixels wide, or `null` when there is none (yet). */
  get(image: Picture | null, instrument: string | null, px: number): HTMLCanvasElement | null {
    if (image !== null) {
      const { url, framed } = image;
      const small = px <= SMALL_PX * (framed ? FRAMED : 1) * 1.15;
      const wanted = this.picture(small ? url.replace('/large/', '/small/') : url, framed);
      if (wanted !== null) return wanted;
      // The other size stands in until this one is here.
      const other = this.cuts.get(small ? url : url.replace('/large/', '/small/'));
      if (other instanceof HTMLCanvasElement) return other;
    }
    return instrument === null ? null : this.icon(instrument);
  }

  private picture(url: string, frame: boolean): HTMLCanvasElement | null {
    const known = this.cuts.get(url);
    if (known !== undefined) return known instanceof HTMLCanvasElement ? known : null;
    this.cuts.set(url, 'loading');
    const picture = new Image();
    // Asked for as a cross-origin picture, so that the map can still be saved as an image.
    picture.crossOrigin = 'anonymous';
    picture.decoding = 'async';
    picture.referrerPolicy = 'no-referrer';
    picture.onload = () => {
      const whole = Math.min(picture.naturalWidth, picture.naturalHeight);
      const side = whole * (frame ? FRAMED : UNFRAMED);
      this.cuts.set(url, whole === 0 ? 'none' : cut(picture, (picture.naturalWidth - side) / 2, (picture.naturalHeight - side) / 2, side, frame));
      this.ready();
    };
    picture.onerror = () => this.cuts.set(url, 'none');
    picture.src = url;
    return null;
  }

  private icon(instrument: string): HTMLCanvasElement | null {
    const at = pairIcon(instrument).base;
    if (at === null) return null;
    const known = this.cuts.get(`icon:${at}`);
    if (known instanceof HTMLCanvasElement) return known;
    if (this.sheet === null) {
      this.sheet = new Image();
      this.sheet.onload = () => this.ready();
      this.sheet.src = sheetUrl;
    }
    if (!this.sheet.complete || this.sheet.naturalWidth === 0) return null;
    const side = this.sheet.naturalWidth / SHEET_COLUMNS;
    const made = cut(this.sheet, (at % SHEET_COLUMNS) * side, Math.floor(at / SHEET_COLUMNS) * side, side, false);
    this.cuts.set(`icon:${at}`, made);
    return made;
  }
}

/** One store for the page: the map, its card and its table show the same pictures. */
export const logos = new Logos();
