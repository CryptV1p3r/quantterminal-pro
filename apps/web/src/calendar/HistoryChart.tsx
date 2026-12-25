import { useState } from 'react';

import { PALETTE } from '../ui/palette.ts';
import type { Point } from './parse.ts';
import { chartForm, figureText, periodLabel } from './view.ts';

interface HistoryChartProps {
  /** Oldest first. */
  points: readonly Point[];
  name: string;
  unit: string | null;
  decimals: number;
}

const [WIDTH, HEIGHT, INSET] = [300, 72, 5];

/** The last figures of an indicator: columns from zero for changes, a line for levels. The figure under the pointer is written above it, the newest otherwise. */
export function HistoryChart({ points, name, unit, decimals }: HistoryChartProps) {
  const [over, setOver] = useState<number | null>(null);
  const last = points.length - 1;
  const at = over ?? last;
  const form = chartForm(points);
  const values = points.map((p) => p.value);
  const [low, high] = [Math.min(...values, ...(form === 'columns' ? [0] : [])), Math.max(...values, ...(form === 'columns' ? [0] : []))];
  const slot = WIDTH / points.length;
  const x = (i: number) => (i + 0.5) * slot;
  const y = (v: number) => INSET + ((high - v) / (high - low || 1)) * (HEIGHT - 2 * INSET);
  const text = (p: Point | undefined) => (p === undefined ? '' : figureText(p.value, unit, decimals));
  return (
    <figure data-testid="calendar-history" data-form={form} data-points={points.length} className="tnum flex flex-col gap-1">
      <figcaption className="flex justify-between text-[12.5px] text-ink-muted">
        <span>{points[at] === undefined ? '' : periodLabel(points[at].period)}</span>
        <span className="text-ink">{text(points[at])}</span>
      </figcaption>
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="block w-full" role="img" aria-label={`${name}, ${periodLabel(points[0]?.period ?? '')} to ${periodLabel(points[last]?.period ?? '')}`} onPointerLeave={() => setOver(null)}>
        {form === 'columns' ? (
          <>
            <line x1={0} x2={WIDTH} y1={y(0)} y2={y(0)} stroke={PALETTE.edge} />
            {points.map((p, i) => {
              const [top, height] = [Math.min(y(p.value), y(0)), Math.max(Math.abs(y(p.value) - y(0)), 1)];
              const width = Math.min(slot - 2, 16);
              return <rect key={p.period} x={x(i) - width / 2} y={top} width={width} height={height} rx={Math.min(1.5, height / 2)} fill={i === at ? PALETTE.ink : PALETTE.faint} />;
            })}
          </>
        ) : (
          <>
            <polyline points={points.map((p, i) => `${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ')} fill="none" stroke={PALETTE.muted} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            {points[at] !== undefined && <circle cx={x(at)} cy={y(points[at].value)} r={4} fill={PALETTE.ink} stroke={PALETTE.raised} strokeWidth={2} />}
          </>
        )}
        {points.map((p, i) => (
          <rect key={p.period} x={i * slot} y={0} width={slot} height={HEIGHT} fill="transparent" onPointerEnter={() => setOver(i)} onPointerDown={() => setOver(i)} />
        ))}
      </svg>
      <span className="flex justify-between text-[12px] text-ink-faint" aria-hidden="true">
        <span>{periodLabel(points[0]?.period ?? '')}</span>
        <span>{periodLabel(points[last]?.period ?? '')}</span>
      </span>
    </figure>
  );
}
