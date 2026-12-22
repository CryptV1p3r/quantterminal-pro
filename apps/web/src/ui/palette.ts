/**
 * The colours of everything drawn on a canvas or by Lightweight Charts, equal to the CSS tokens in
 * `index.css` (`palette.test.ts` compares them). The interface itself is neutral: colour is kept
 * for the market, meaning price direction, coin icons and what the user puts on a chart.
 */
export const PALETTE = {
  /** Behind and between the panels. */
  canvas: '#08090a',
  /** Panels and charts. */
  panel: '#101113',
  /** Menus, inputs, the selected row. */
  raised: '#1a1c1f',
  hover: '#212327',
  /** Hairlines and grid lines. */
  line: '#1c1e21',
  edge: '#2c2f34',
  ink: '#e6e8ea',
  muted: '#8d9299',
  faint: '#5e636a',
  up: '#2fb98a',
  down: '#ee5d6c',
  warn: '#eba53a',
  /** Drawings, positions, icebergs: marks the user or the engine puts on the market. */
  mark: '#5ab0f2',
} as const;

/** `#rrggbb` with an alpha, as `rgba(…)`. */
export function alpha(hex: string, a: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

/** Type for canvas text, the same families as the interface. */
export const CANVAS_SANS = '"IBM Plex Sans", ui-sans-serif, system-ui, sans-serif';
export const CANVAS_MONO = '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

/** Lines the user adds to a chart, in the order they are handed out. None of them reads as an up or a down. */
export const SERIES_COLORS = ['#eba53a', '#5ab0f2', '#b388eb', '#4dc4c9', '#f08ab4', '#b9c95a', '#f2825a', '#8b9cf5'] as const;

/** Swatches offered for drawings and indicator lines: greys, then one row of hues. */
export const SWATCHES = [
  '#e6e8ea', '#b4b8bd', '#8d9299', '#5e636a', '#2c2f34', '#08090a',
  '#ee5d6c', '#f2825a', '#eba53a', '#f0d35b', '#b9c95a', '#2fb98a',
  '#4dc4c9', '#5ab0f2', '#4f7df0', '#8b9cf5', '#b388eb', '#f08ab4',
] as const;
