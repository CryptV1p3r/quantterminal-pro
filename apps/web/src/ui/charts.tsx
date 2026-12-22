import { PALETTE } from './palette.ts';
/** Small SVG charts for the panels: a line, a histogram and paired bars. */

interface LineChartProps {
  values: readonly number[];
  width?: number;
  height?: number;
  color?: string;
  /** A horizontal reference value (for example the starting equity). */
  baseline?: number;
  testId?: string;
}

function extent(values: readonly number[], extra: readonly number[] = []): [number, number] {
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const v of [...values, ...extra]) {
    if (!Number.isFinite(v)) continue;
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  if (!Number.isFinite(lo)) return [0, 1];
  return lo === hi ? [lo - 1, hi + 1] : [lo, hi];
}

export function LineChart({ values, width = 320, height = 90, color = PALETTE.ink, baseline, testId }: LineChartProps) {
  const [lo, hi] = extent(values, baseline === undefined ? [] : [baseline]);
  const x = (i: number) => (values.length <= 1 ? 0 : (i / (values.length - 1)) * width);
  const y = (v: number) => height - ((v - lo) / (hi - lo)) * (height - 4) - 2;
  const points = values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  return (
    <svg data-testid={testId} width="100%" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="block" style={{ height }}>
      {baseline !== undefined && <line x1={0} x2={width} y1={y(baseline)} y2={y(baseline)} stroke={PALETTE.edge} strokeDasharray="3 3" />}
      <polyline points={points} fill="none" stroke={color} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

interface HistogramProps {
  counts: readonly number[];
  width?: number;
  height?: number;
  color?: (index: number) => string;
  /** A marker position as a fraction of the width (for example a percentile). */
  markers?: readonly { at: number; color: string; label: string }[];
  testId?: string;
}

export function Histogram({ counts, width = 320, height = 70, color = () => PALETTE.ink, markers = [], testId }: HistogramProps) {
  const max = Math.max(1, ...counts);
  const w = width / Math.max(counts.length, 1);
  return (
    <svg data-testid={testId} width="100%" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="block" style={{ height }}>
      {counts.map((c, i) => {
        const h = (c / max) * (height - 12);
        return <rect key={i} x={i * w + 0.5} y={height - h} width={Math.max(w - 1, 0.5)} height={h} fill={color(i)} opacity={0.8} />;
      })}
      {markers.map((m) => (
        <g key={m.label}>
          <line x1={m.at * width} x2={m.at * width} y1={0} y2={height} stroke={m.color} strokeDasharray="2 2" />
          <text x={Math.min(m.at * width + 3, width - 40)} y={9} fill={m.color} fontSize={9}>
            {m.label}
          </text>
        </g>
      ))}
    </svg>
  );
}

interface PairedBarsProps {
  pairs: readonly [number | null, number | null][];
  width?: number;
  height?: number;
  colors?: [string, string];
  testId?: string;
}

/** Two bars per group around a zero line (for example in-sample and out-of-sample Sharpe). */
export function PairedBars({ pairs, width = 320, height = 80, colors = [PALETTE.faint, PALETTE.ink], testId }: PairedBarsProps) {
  const values = pairs.flatMap(([a, b]) => [a ?? 0, b ?? 0]);
  const [lo, hi] = extent(values, [0]);
  const y = (v: number) => height - ((v - lo) / (hi - lo)) * (height - 4) - 2;
  const group = width / Math.max(pairs.length, 1);
  const bar = Math.max(group / 2 - 2, 1);
  return (
    <svg data-testid={testId} width="100%" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="block" style={{ height }}>
      <line x1={0} x2={width} y1={y(0)} y2={y(0)} stroke={PALETTE.edge} />
      {pairs.map(([a, b], i) =>
        [a, b].map((v, j) => {
          if (v === null) return null;
          const top = Math.min(y(v), y(0));
          return <rect key={`${i}-${j}`} x={i * group + 1 + j * (bar + 1)} y={top} width={bar} height={Math.max(Math.abs(y(v) - y(0)), 1)} fill={colors[j]} />;
        }),
      )}
    </svg>
  );
}
