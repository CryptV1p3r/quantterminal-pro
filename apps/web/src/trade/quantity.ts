/**
 * How much one order trades: the ticket and the Sell and Buy buttons on the chart share one
 * quantity for each market, and the browser remembers it. It is kept as typed, so that a
 * half-written number stays in its box.
 */

const KEY = 'qt.trade.quantities';
const MOST = 200;
/** What a first order is roughly worth, in the quote currency. */
const WORTH = 500;

/** The quantity a market starts with: the power of ten that comes nearest to a small order. */
export function defaultQty(price: number | null): string {
  if (price === null || !Number.isFinite(price) || price === 0) return '0.01';
  const power = Math.min(8, Math.max(-8, Math.round(Math.log10(WORTH / Math.abs(price)))));
  return power < 0 ? (10 ** power).toFixed(-power) : String(10 ** power);
}

/** The number in a quantity box, or `null` when nothing can be sent with it. */
export function readQty(text: string): number | null {
  const qty = text.trim() === '' ? Number.NaN : Number(text.trim().replace(',', '.'));
  return Number.isFinite(qty) && qty > 0 ? qty : null;
}

export type Quantities = Readonly<Record<string, string>>;

/** `all` with the quantity of `symbol`; the markets touched longest ago make room. */
export function withQty(all: Quantities, symbol: string, text: string): Quantities {
  const others = Object.entries(all).filter(([key]) => key !== symbol);
  return Object.fromEntries([...others.slice(1 - MOST), [symbol, text]]);
}

export function loadQuantities(): Quantities {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? '{}');
    if (typeof stored !== 'object' || stored === null) return {};
    return Object.fromEntries(Object.entries(stored).filter((e): e is [string, string] => typeof e[1] === 'string' && readQty(e[1]) !== null));
  } catch {
    return {};
  }
}

export function saveQuantities(all: Quantities): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // Storage unavailable: the quantities last for this page.
  }
}
