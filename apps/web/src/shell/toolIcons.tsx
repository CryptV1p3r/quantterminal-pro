/** Icons of the drawing tools and the chart types, drawn on a 24-unit grid with one stroke width. */

import type { ReactNode } from 'react';

import type { ChartType } from '../chart/types.ts';
import type { ChartTool } from '../drawings/model.ts';

const dot = (x: number, y: number) => <circle key={`${x},${y}`} cx={x} cy={y} r="1.6" fill="currentColor" stroke="none" />;
const dots = (...points: [number, number][]) => points.map(([x, y]) => dot(x, y));

const TOOLS: Record<ChartTool, ReactNode> = {
  trendline: <><path d="M5 19 19 5" />{dots([5, 19], [19, 5])}</>,
  ray: <><path d="M5 19 21.5 2.5" />{dots([5, 19], [13, 11])}</>,
  extended: <><path d="M2.5 21.5l19-19" />{dots([8, 16], [16, 8])}</>,
  info_line: <><path d="M4 20 14 10" />{dots([4, 20], [14, 10])}<path d="M17 4h4M17 7.5h4M17 11h4" /></>,
  arrow: <path d="M5 19 19 5M11 5h8v8" />,
  hline: <><path d="M3 12h18" />{dots([12, 12])}</>,
  hray: <><path d="M6 12h15" />{dots([6, 12])}</>,
  vline: <><path d="M12 3v18" />{dots([12, 12])}</>,
  crossline: <><path d="M12 3v18M3 12h18" />{dots([12, 12])}</>,
  channel: <><path d="M4 15 16 3M8 21 20 9" />{dots([4, 15], [16, 3], [14, 15])}</>,
  regression: <><path d="M3 18 21 6" /><path d="M3 13 17 3.7M7 20.3 21 11" strokeDasharray="2 2.4" /></>,
  pitchfork: <><path d="M4 20 20 4M10 7l5-5M17 14l5-5M10 7l7 7" />{dots([4, 20], [10, 7], [17, 14])}</>,
  fib: <><path d="M3 4h18M3 9.5h18M3 13h18M3 20h18" /><path d="M5 20 19 4" strokeDasharray="2 2.5" /></>,
  fib_ext: <><path d="M12 4h9M12 9h9M12 13h9M12 20h9" /><path d="M3 19 7 8l4 6" />{dots([3, 19], [7, 8], [11, 14])}</>,
  fib_fan: <><path d="M4 20 20 4M4 20 20 10M4 20l16-4M4 20 13 4" />{dots([4, 20])}</>,
  fib_time: <path d="M4 4v16M7 4v16M12 4v16M20 4v16" />,
  gann_fan: <><path d="M4 20h16M4 20V4M4 20 20 4M4 20l16-8M4 20 12 4" />{dots([4, 20])}</>,
  cyclic: <path d="M4 4v16M9.3 4v16M14.6 4v16M20 4v16" />,
  xabcd: <><path d="M3 19 7 6l5 8 4-6 5 11z" /><path d="M7 6 12 14 3 19" />{dots([7, 6], [12, 14], [16, 8])}</>,
  abcd: <><path d="M4 19 9 7l5 7 6-10" />{dots([4, 19], [9, 7], [14, 14], [20, 4])}</>,
  head_shoulders: <path d="M2.5 19 6 11l3 5 3-11 3 11 3-5 3.5 8M7 17h10" />,
  elliott_impulse: <><path d="M3 20 7 13l3 4 5-11 3 5 3-8" />{dots([7, 13], [10, 17], [15, 6], [18, 11])}</>,
  elliott_abc: <><path d="M4 5l5 11 5-6 6 10" />{dots([9, 16], [14, 10])}</>,
  long_position: <><rect x="4" y="4" width="16" height="10" rx="1" /><path d="M4 14h16v6H4z" fill="currentColor" fillOpacity="0.25" /><path d="M12 11.5v-5M10 8.3l2-2 2 2" /></>,
  short_position: <><path d="M4 4h16v6H4z" fill="currentColor" fillOpacity="0.25" /><rect x="4" y="10" width="16" height="10" rx="1" /><path d="M12 12.5v5M10 15.7l2 2 2-2" /></>,
  price_range: <path d="M5 4h14M5 20h14M12 7v10M9 9.5 12 6.5l3 3M9 14.5l3 3 3-3" />,
  date_range: <path d="M4 5v14M20 5v14M7 12h10M9.5 9 6.5 12l3 3M14.5 9l3 3-3 3" />,
  date_price_range: <><rect x="4" y="4" width="16" height="16" rx="1" /><path d="M12 7v10M10 9l2-2 2 2M7 12h10M15 10l2 2-2 2" /></>,
  avwap: <><path d="M5 18c4-1 4-9 8-9s4 4 8 2" />{dots([5, 18])}<path d="M5 21v-3" /></>,
  vp_fixed: <path d="M4 3v18M4 5h5M4 9h9M4 13h14M4 17h7" strokeWidth="2.2" />,
  brush: <path d="M3 18c3 0 2-6 6-6s2 5 5 5 2-9 7-11" />,
  highlighter: <path d="M4 16c4-6 6 4 9-1s4-6 7-5" strokeWidth="4.5" opacity="0.75" />,
  rectangle: <><rect x="4" y="6" width="16" height="12" />{dots([4, 18], [20, 6])}</>,
  ellipse: <><ellipse cx="12" cy="12" rx="8.5" ry="6" />{dots([12, 6], [12, 18])}</>,
  triangle: <><path d="M4 19 12 5l8 14z" />{dots([4, 19], [12, 5], [20, 19])}</>,
  path: <><path d="M4 19 9 8l6 7 5-10M16.5 5H20v3.6" />{dots([4, 19], [9, 8], [15, 15])}</>,
  arrow_up: <path d="M12 20V5M6 11l6-6 6 6" />,
  arrow_down: <path d="M12 4v15M6 13l6 6 6-6" />,
  note: <path d="M5 6V4.5h14V6M12 4.5v15M9.5 19.5h5" />,
  callout: <path d="M9 4h11v9h-7l-7 7 3-7z" />,
  price_label: <path d="M4 7h11l5 5-5 5H4zM8 12h6" />,
  flag: <path d="M6 21V4M6 4h12l-3 4 3 4H6" />,
  zoom: <path d="M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.2 15.2 20.5 20.5M10.5 7.8v5.4M7.8 10.5h5.4" />,
  ruler: <path d="M3 16 16 3l5 5L8 21zM7 12l2 2M10 9l2.8 2.8M13 6l2 2" />,
};

const candle = (x: number, top: number, bottom: number, filled: boolean, wick: [number, number]) => (
  <g key={x}>
    <path d={`M${x + 2} ${wick[0]}V${top}M${x + 2} ${bottom}V${wick[1]}`} />
    <rect x={x} y={top} width="4" height={bottom - top} fill={filled ? 'currentColor' : 'none'} />
  </g>
);

const TYPES: Record<ChartType, ReactNode> = {
  bars: <path d="M7 4v15M4 15h3M7 7h3M17 5v15M14 9h3M17 17h3" />,
  candles: <>{candle(5, 8, 17, true, [4, 20])}{candle(15, 6, 13, true, [3, 18])}</>,
  hollow: <>{candle(5, 8, 17, false, [4, 20])}{candle(15, 6, 13, true, [3, 18])}</>,
  volume_candles: <><rect x="3.5" y="7" width="7.5" height="10" fill="currentColor" /><path d="M7.2 4v3M7.2 17v3" />{candle(15.5, 8, 14, true, [5, 18])}</>,
  heikin_ashi: <>{candle(3, 12, 18, true, [12, 21])}{candle(10, 8, 15, true, [8, 18])}{candle(17, 4, 11, true, [3, 14])}</>,
  line: <path d="M3 17 8 9l5 5 8-10" />,
  line_markers: <><path d="M3 17 8 9l5 5 8-10" />{dots([3, 17], [8, 9], [13, 14], [21, 4])}</>,
  step: <path d="M3 18h5v-6h5V8h4V4h4" />,
  area: <><path d="M3 15 8 8l5 5 8-9" /><path d="M3 15 8 8l5 5 8-9v16H3z" fill="currentColor" fillOpacity="0.25" stroke="none" /></>,
  hlc_area: <><path d="M3 11 9 5l6 4 6-5M3 19l6-5 6 4 6-6" strokeDasharray="2 2" /><path d="M3 15 9 9.5l6 4L21 8" /></>,
  baseline: <><path d="M3 16 8 7l5 6 4 4 4-9" /><path d="M3 12h18" strokeDasharray="2 2.4" /></>,
  columns: <path d="M5 20v-7M10 20V8M15 20v-9M20 20V4" strokeWidth="2.6" />,
  high_low: <path d="M6 7v11M12 4v12M18 8v12" strokeWidth="3" />,
  renko: <><rect x="3" y="14" width="6" height="5" fill="currentColor" /><rect x="9" y="9" width="6" height="5" fill="currentColor" /><rect x="15" y="4" width="6" height="5" /></>,
  line_break: <><rect x="4" y="11" width="4.5" height="9" fill="currentColor" /><rect x="9.8" y="6" width="4.5" height="5" fill="currentColor" /><rect x="15.6" y="6" width="4.5" height="10" /></>,
  range_bars: <path d="M5 10v9M3 17h2M5 11h2M12 6v9M10 13h2M12 7h2M19 3v9M17 10h2M19 4h2" />,
  kagi: <path d="M4 20V9h5v6h5V4h6v8" />,
  point_figure: <path d="M4 15l4 4M8 15l-4 4M4 9l4 4M8 9l-4 4M4 3l4 4M8 3 4 7M17 5a2.2 2.2 0 1 0 .01 0M17 11a2.2 2.2 0 1 0 .01 0M17 17a2.2 2.2 0 1 0 .01 0" />,
};

function Glyph({ children, className = 'size-[18px]' }: { children: ReactNode; className?: string | undefined }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      {children}
    </svg>
  );
}

export const ToolIcon = ({ tool, className }: { tool: ChartTool; className?: string }) => <Glyph className={className}>{TOOLS[tool]}</Glyph>;
export const ChartTypeIcon = ({ type, className }: { type: ChartType; className?: string }) => <Glyph className={className}>{TYPES[type]}</Glyph>;
