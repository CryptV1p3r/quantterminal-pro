/** Painting the DOM ladder and the order book on canvases sized for the device's pixel ratio. */

import { priceFormatter } from '../chart/priceFormat.ts';
import { alpha, CANVAS_SANS, PALETTE } from '../ui/palette.ts';
import { formatSize, sizeDecimals, type BookRowView, type LadderView } from './model.ts';

export const LADDER_ROW = 18;
export const BOOK_ROW = 20;
/** Height of the last price between the asks and the bids. */
export const BOOK_MID = 44;

/** Matches the canvas to its box and clears it; `null` while it has no size. */
function begin(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; width: number; height: number } | null {
  const ctx = canvas.getContext('2d');
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (ctx === null || width === 0 || height === 0) return null;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.textBaseline = 'middle';
  return { ctx, width, height };
}

const LADDER = { sold: 0.15, bid: 0.22, price: 0.26, ask: 0.22 } as const;

/** Sold, bids, price, asks, bought: one row per price step, with depth bars growing from the price. */
export function paintLadder(canvas: HTMLCanvasElement, view: LadderView, decimals: number): void {
  const at = begin(canvas);
  if (at === null) return;
  const { ctx, width, height } = at;
  const bidX = width * LADDER.sold;
  const priceX = bidX + width * LADDER.bid;
  const askX = priceX + width * LADDER.price;
  const boughtX = askX + width * LADDER.ask;
  const price = priceFormatter(decimals);
  ctx.fillStyle = PALETTE.raised;
  ctx.fillRect(priceX, 0, askX - priceX, height);
  ctx.font = `11.5px ${CANVAS_SANS}`;
  for (const [i, row] of view.rows.entries()) {
    const y = i * LADDER_ROW;
    const mid = y + LADDER_ROW / 2 + 0.5;
    if (row.bid > 0 && view.maxSize > 0) {
      const w = Math.max(1, (row.bid / view.maxSize) * (priceX - bidX));
      ctx.fillStyle = alpha(PALETTE.up, row.best === 'bid' ? 0.42 : 0.2);
      ctx.fillRect(priceX - w, y + 1, w, LADDER_ROW - 1);
    }
    if (row.ask > 0 && view.maxSize > 0) {
      ctx.fillStyle = alpha(PALETTE.down, row.best === 'ask' ? 0.42 : 0.2);
      ctx.fillRect(askX, y + 1, Math.max(1, (row.ask / view.maxSize) * (boughtX - askX)), LADDER_ROW - 1);
    }
    if (row.absorption !== null) {
      ctx.strokeStyle = alpha(PALETTE.warn, row.absorption.broken_ts_ms === null ? 1 : 0.45);
      ctx.lineWidth = 1.5;
      ctx.strokeRect(priceX + 1, y + 1.5, askX - priceX - 2, LADDER_ROW - 2);
    }
    ctx.textAlign = 'right';
    ctx.fillStyle = PALETTE.down;
    if (row.sold > 0) ctx.fillText(formatSize(row.sold), bidX - 6, mid);
    ctx.fillStyle = PALETTE.ink;
    if (row.bid > 0) ctx.fillText(formatSize(row.bid), priceX - 6, mid);
    ctx.textAlign = 'left';
    if (row.ask > 0) ctx.fillText(formatSize(row.ask), askX + 6, mid);
    ctx.fillStyle = PALETTE.up;
    if (row.bought > 0) ctx.fillText(formatSize(row.bought), boughtX + 6, mid);
    ctx.textAlign = 'center';
    ctx.fillStyle = row.best === 'bid' ? PALETTE.up : row.best === 'ask' ? PALETTE.down : row.known ? PALETTE.muted : PALETTE.faint;
    ctx.fillText(price(row.price), (priceX + askX) / 2, mid);
    if (row.iceberg !== null) {
      const x = row.iceberg.side === 'bid' ? bidX + 7 : boughtX - 7;
      ctx.fillStyle = PALETTE.mark;
      ctx.beginPath();
      ctx.moveTo(x, mid - 4);
      ctx.lineTo(x + 4, mid);
      ctx.lineTo(x, mid + 4);
      ctx.lineTo(x - 4, mid);
      ctx.fill();
    }
  }
}

export interface BookPicture {
  /** Best first. */
  bids: readonly BookRowView[];
  asks: readonly BookRowView[];
  /** Price step of the rows, for their decimals. */
  decimals: number;
  /** Last trade and whether it moved up or down (`null` before the first). */
  last: { price: number; tone: 'up' | 'down' | null } | null;
  lastDecimals: number;
  spread: number | null;
}

/**
 * Asks above, bids below, both from the middle outward, with the running total as a bar behind
 * each row and the last price and spread in between.
 */
export function paintBook(canvas: HTMLCanvasElement, book: BookPicture, side: number): void {
  const at = begin(canvas);
  if (at === null) return;
  const { ctx, width } = at;
  const deepest = Math.max(book.bids.at(-1)?.total ?? 0, book.asks.at(-1)?.total ?? 0);
  const price = priceFormatter(book.decimals);
  const totals = priceFormatter(sizeDecimals(deepest));
  const largest = Math.max(0, ...book.bids.map((r) => r.size), ...book.asks.map((r) => r.size));
  const sizes = priceFormatter(sizeDecimals(largest));
  const middle = side * BOOK_ROW;
  const paintSide = (rows: readonly BookRowView[], colour: string, yOf: (i: number) => number): void => {
    // One stepped area per side reads as depth; separate bars read as a table.
    ctx.fillStyle = alpha(colour, 0.13);
    rows.forEach((row, i) => {
      if (deepest > 0) {
        const w = (row.total / deepest) * width;
        ctx.fillRect(width - w, yOf(i), w, BOOK_ROW);
      }
    });
    rows.forEach((row, i) => {
      const mid = yOf(i) + BOOK_ROW / 2 + 0.5;
      ctx.textAlign = 'left';
      ctx.fillStyle = colour;
      ctx.fillText(price(row.price), 12, mid);
      ctx.textAlign = 'right';
      ctx.fillStyle = PALETTE.ink;
      ctx.fillText(sizes(row.size), width * 0.66, mid);
      ctx.fillStyle = PALETTE.muted;
      ctx.fillText(totals(row.total), width - 12, mid);
    });
  };
  ctx.font = `12px ${CANVAS_SANS}`;
  paintSide(book.asks, PALETTE.down, (i) => middle - (i + 1) * BOOK_ROW);
  paintSide(book.bids, PALETTE.up, (i) => middle + BOOK_MID + i * BOOK_ROW);
  const y = middle + BOOK_MID / 2 + 0.5;
  if (book.last !== null) {
    ctx.textAlign = 'left';
    ctx.font = `600 19px ${CANVAS_SANS}`;
    ctx.fillStyle = book.last.tone === null ? PALETTE.ink : book.last.tone === 'up' ? PALETTE.up : PALETTE.down;
    ctx.fillText(priceFormatter(book.lastDecimals)(book.last.price), 12, y);
  }
  if (book.spread !== null) {
    ctx.textAlign = 'right';
    ctx.font = `12px ${CANVAS_SANS}`;
    ctx.fillStyle = PALETTE.muted;
    ctx.fillText(`Spread ${priceFormatter(book.lastDecimals)(book.spread)}`, width - 12, y);
  }
}
