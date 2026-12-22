/**
 * Bid/ask footprint candles as a Lightweight Charts v5 custom series. Each bar is a column of
 * price rows: volume sold into the bid on the left, bought from the ask on the right, shaded by
 * size, with imbalanced cells highlighted, the bar's point of control outlined and its value area
 * marked. Text appears when rows and columns are large enough to read; otherwise the column is a
 * heat strip. Only the visible bars are painted, so panning stays at the display's frame rate.
 */

import type {
  CustomData,
  CustomSeriesOptions,
  CustomSeriesPricePlotValues,
  CustomSeriesWhitespaceData,
  ICustomSeriesPaneRenderer,
  ICustomSeriesPaneView,
  PaneRendererCustomData,
  PriceToCoordinateConverter,
  Time,
} from 'lightweight-charts';
import { customSeriesDefaultOptions } from 'lightweight-charts';

import { formatSize, type FootprintItem } from './model.ts';
import { alpha, CANVAS_SANS, PALETTE } from '../ui/palette.ts';

export type FootprintData = CustomData<Time> & Omit<FootprintItem, 'time'>;

export interface FootprintOptions extends CustomSeriesOptions {
  upColor: string;
  downColor: string;
  bidColor: string;
  askColor: string;
  bidImbalanceColor: string;
  askImbalanceColor: string;
  pocColor: string;
  textColor: string;
  /** Draw the numbers when a row is at least this tall (CSS pixels). */
  minTextRowHeight: number;
}

const DEFAULTS: FootprintOptions = {
  ...customSeriesDefaultOptions,
  upColor: PALETTE.up,
  downColor: PALETTE.down,
  bidColor: PALETTE.down,
  askColor: PALETTE.up,
  bidImbalanceColor: '#ff8a95',
  askImbalanceColor: '#6fe8bd',
  pocColor: PALETTE.warn,
  textColor: '#c9cccf',
  minTextRowHeight: 9,
  priceLineVisible: false,
  lastValueVisible: true,
};

type Target = Parameters<ICustomSeriesPaneRenderer['draw']>[0];

/** Painting statistics of the last frame (read by the E2E tests through the DOM). */
export interface FootprintPaintStats {
  bars: number;
  cells: number;
  imbalances: number;
  text: boolean;
}

/** A size in as many digits as fit `width`, down to one; nothing when even that is too wide. */
function fitted(ctx: CanvasRenderingContext2D, size: number, width: number): string {
  let text = formatSize(size);
  for (let digits = 3; digits > 0 && ctx.measureText(text).width > width; digits -= 1) text = formatSize(Number(size.toPrecision(digits)));
  return ctx.measureText(text).width > width ? '' : text;
}

class FootprintRenderer implements ICustomSeriesPaneRenderer {
  data: PaneRendererCustomData<Time, FootprintData> | null = null;
  options: FootprintOptions = DEFAULTS;
  onPaint: ((stats: FootprintPaintStats) => void) | null = null;

  draw(target: Target, priceToY: PriceToCoordinateConverter): void {
    const data = this.data;
    if (data === null || data.visibleRange === null) return;
    const o = this.options;
    const stats: FootprintPaintStats = { bars: 0, cells: 0, imbalances: 0, text: false };
    target.useMediaCoordinateSpace(({ context: ctx }) => {
      const spacing = data.barSpacing * Math.max(1, data.conflationFactor);
      const width = Math.max(2, spacing * 0.86);
      const half = width / 2;
      for (let i = data.visibleRange!.from; i < data.visibleRange!.to; i++) {
        const item = data.bars[i];
        if (item === undefined) continue;
        const bar = item.originalData;
        if (bar.prices === undefined) continue;
        stats.bars++;
        const x = item.x;
        const tickHalf = bar.tickSize / 2;
        const rowTop = (price: number) => priceToY(price + bar.rowSize - tickHalf);
        const rowBottom = (price: number) => priceToY(price - tickHalf);
        const y0 = rowTop(bar.prices[0] ?? 0);
        const y1 = rowBottom(bar.prices[0] ?? 0);
        const rowHeight = y0 === null || y1 === null ? 0 : Math.abs(y1 - y0);
        const showText = rowHeight >= o.minTextRowHeight && width >= 44;
        stats.text ||= showText;
        // Sizes shrink with their cell, so neighbours never run into each other.
        const fontPx = Math.min(11, Math.max(7, rowHeight * 0.78), Math.max(8, (half - 4) / 2.4));
        if (showText) {
          ctx.font = `${fontPx}px ${CANVAS_SANS}`;
          ctx.textBaseline = 'middle';
        }
        const scale = bar.maxCell > 0 ? 1 / bar.maxCell : 0;
        for (let j = 0; j < bar.prices.length; j++) {
          const price = bar.prices[j] ?? 0;
          const top = rowTop(price);
          const bottom = rowBottom(price);
          if (top === null || bottom === null) continue;
          const h = Math.max(1, bottom - top - (rowHeight > 4 ? 1 : 0));
          const bid = bar.bid[j] ?? 0;
          const ask = bar.ask[j] ?? 0;
          if (bid === 0 && ask === 0) continue;
          stats.cells++;
          const sellImb = bar.sellImbalance[j] === true;
          const buyImb = bar.buyImbalance[j] === true;
          ctx.fillStyle = alpha(o.bidColor, 0.1 + 0.55 * bid * scale);
          ctx.fillRect(x - half, top, half - 0.5, h);
          ctx.fillStyle = alpha(o.askColor, 0.1 + 0.55 * ask * scale);
          ctx.fillRect(x + 0.5, top, half - 0.5, h);
          if (sellImb || buyImb) {
            stats.imbalances += Number(sellImb) + Number(buyImb);
            ctx.lineWidth = 1;
            if (sellImb) {
              ctx.strokeStyle = o.bidImbalanceColor;
              ctx.strokeRect(x - half + 0.5, top + 0.5, half - 1.5, h - 1);
            }
            if (buyImb) {
              ctx.strokeStyle = o.askImbalanceColor;
              ctx.strokeRect(x + 1, top + 0.5, half - 1.5, h - 1);
            }
          }
          if (bar.poc !== null && Math.abs(price - bar.poc) < tickHalf) {
            ctx.strokeStyle = o.pocColor;
            ctx.lineWidth = 1.5;
            ctx.strokeRect(x - half, top, width, h);
          }
          if (showText) {
            const mid = top + h / 2;
            ctx.fillStyle = sellImb ? o.bidImbalanceColor : o.textColor;
            ctx.textAlign = 'right';
            ctx.fillText(fitted(ctx, bid, half - 3), x - 2.5, mid);
            ctx.fillStyle = buyImb ? o.askImbalanceColor : o.textColor;
            ctx.textAlign = 'left';
            ctx.fillText(fitted(ctx, ask, half - 3), x + 2.5, mid);
          }
        }
        // Candle: wick and body on the column's left edge, value area as a bracket on the right.
        const yHigh = priceToY(bar.high);
        const yLow = priceToY(bar.low);
        const yOpen = priceToY(bar.open);
        const yClose = priceToY(bar.close);
        if (yHigh !== null && yLow !== null && yOpen !== null && yClose !== null) {
          const colour = bar.close >= bar.open ? o.upColor : o.downColor;
          const edge = x - half - 3;
          ctx.fillStyle = colour;
          ctx.fillRect(edge, yHigh, 1, Math.max(1, yLow - yHigh));
          ctx.fillRect(edge - 1, Math.min(yOpen, yClose), 3, Math.max(1, Math.abs(yClose - yOpen)));
        }
        if (bar.valueAreaHigh !== null && bar.valueAreaLow !== null) {
          const vah = rowTop(bar.valueAreaHigh);
          const val = rowBottom(bar.valueAreaLow);
          if (vah !== null && val !== null) {
            ctx.fillStyle = alpha(PALETTE.muted, 0.5);
            ctx.fillRect(x + half + 1, vah, 1.5, Math.max(1, val - vah));
          }
        }
        if (showText && yLow !== null) {
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.fillStyle = bar.delta >= 0 ? o.upColor : o.downColor;
          ctx.fillText(`Δ ${bar.delta >= 0 ? '+' : ''}${formatSize(bar.delta)}`, x, yLow + rowHeight * 0.6 + 2);
          ctx.textBaseline = 'middle';
        }
      }
    });
    this.onPaint?.(stats);
  }
}

/** The custom series view: `chart.addCustomSeries(new FootprintSeries())`. */
export class FootprintSeries implements ICustomSeriesPaneView<Time, FootprintData, FootprintOptions> {
  private readonly paint = new FootprintRenderer();

  set onPaint(listener: ((stats: FootprintPaintStats) => void) | null) {
    this.paint.onPaint = listener;
  }

  renderer(): ICustomSeriesPaneRenderer {
    return this.paint;
  }

  update(data: PaneRendererCustomData<Time, FootprintData>, options: FootprintOptions): void {
    this.paint.data = data;
    this.paint.options = options;
  }

  priceValueBuilder(row: FootprintData): CustomSeriesPricePlotValues {
    return [row.low, row.high, row.close];
  }

  isWhitespace(row: FootprintData | CustomSeriesWhitespaceData<Time>): row is CustomSeriesWhitespaceData<Time> {
    return (row as Partial<FootprintData>).prices === undefined;
  }

  defaultOptions(): FootprintOptions {
    return DEFAULTS;
  }
}
