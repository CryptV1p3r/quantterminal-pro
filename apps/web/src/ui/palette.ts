/**
 * The colours of everything drawn on a canvas or by Lightweight Charts, equal to the CSS tokens in
 * `index.css` (`palette.test.ts` compares them). The interface itself is neutral: colour is kept
 * for the market, meaning price direction, coin icons and what the user puts on a chart.
 */
export const PALETTE = {
  /** Behind and between the panels. */
  canvas: '#000000',
  /** Panels and charts. */
  panel: '#000000',
  /** Menus, inputs, the selected row. */
  raised: '#1f1f1f',
  hover: '#2a2a2a',
  /** Hairlines. */
  line: '#262626',
  edge: '#3a3a3a',
  /** Grid lines of a chart. */
  grid: '#1a1a1a',
  ink: '#e6e6e6',
  muted: '#9c9c9c',
  faint: '#757575',
  up: '#22ab94',
  down: '#f23645',
  warn: '#f7a02b',
  /** Drawings, positions, icebergs: marks the user or the engine puts on the market. */
  mark: '#5ab0f2',
  /** The Buy button of a chart while it can trade. */
  buy: '#2c63f0',
} as const;

/** `#rrggbb` with an alpha, as `rgba(…)`. */
export function alpha(hex: string, a: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

/** Black or white text for a filled `#rrggbb` label, by the rule Lightweight Charts has for its own. */
export function inkOn(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return 0.199 * ((n >> 16) & 255) + 0.687 * ((n >> 8) & 255) + 0.114 * (n & 255) > 160 ? '#000000' : '#ffffff';
}

/** The neutral colours of a chart with a light background; the coloured ones stay as they are. */
export const LIGHT = {
  canvas: '#ffffff',
  panel: '#ffffff',
  raised: '#ececec',
  hover: '#dedede',
  line: '#dcdcdc',
  edge: '#c8c8c8',
  ink: '#1a1a1a',
  muted: '#5c5c5c',
  faint: '#808080',
} as const;

export const isLight = (background: string): boolean => inkOn(background) === '#000000';

/** The neutral colours that can be read on `background`. */
export const neutralsOn = (background: string): Record<keyof typeof LIGHT, string> => (isLight(background) ? LIGHT : PALETTE);

/** Type for canvas text, the same families as the interface. */
export const CANVAS_SANS = '"IBM Plex Sans", ui-sans-serif, system-ui, sans-serif';
export const CANVAS_MONO = '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

/** Lines the user adds to a chart, in the order they are handed out. None of them reads as an up or a down. */
export const SERIES_COLORS = ['#f7a02b', '#5ab0f2', '#b388eb', '#4dc4c9', '#f08ab4', '#b9c95a', '#f2825a', '#8b9cf5'] as const;

/** Swatches offered for drawings and indicator lines: greys, then one row of hues. */
export const SWATCHES = [
  '#e6e6e6', '#bdbdbd', '#9c9c9c', '#757575', '#3a3a3a', '#000000',
  '#f23645', '#f2825a', '#f7a02b', '#f0d35b', '#b9c95a', '#22ab94',
  '#4dc4c9', '#5ab0f2', '#4f7df0', '#8b9cf5', '#b388eb', '#f08ab4',
] as const;
