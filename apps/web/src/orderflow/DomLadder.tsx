import type { Absorption, BookSnapshot, Iceberg } from '@quantterminal/quant-wasm';
import type { TradeColumns } from '@quantterminal/sdk';
import { bookSteps } from '@quantterminal/sdk/live';
import { Crosshair, Pause, Play } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type WheelEvent } from 'react';

import { DomColumns, DomFacts, ladderFacts, TradedWindow } from './LadderParts.tsx';
import { ladderView, lastAtOrBefore, stepDecimals, storedStep } from './model.ts';
import { LADDER_ROW, paintLadder } from './paint.ts';
import { useBox } from './usePaint.ts';

interface Props {
  snapshots: readonly BookSnapshot[];
  trades: TradeColumns;
  icebergs: readonly Iceberg[];
  absorptions: readonly Absorption[];
  tickSize: number;
  timeMs: number;
  startMs: number;
  endMs: number;
  onTime: (ms: number) => void;
}

const SPEEDS = [1, 5, 20, 60] as const;

const clock = (ms: number) => new Date(ms).toISOString().slice(11, 23);

/**
 * The depth of market ladder of a stored tape at a point in time: resting bids and asks from the
 * replayed book, volume traded at each price over the last seconds, icebergs and absorption while
 * they last. Scroll to move through prices, click a row to centre it, drag the time slider or play
 * the tape at 1 to 60 times its speed.
 */
export function DomLadder({ snapshots, trades, icebergs, absorptions, tickSize, timeMs, startMs, endMs, onTime }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState(0);
  const [size, setSize] = useState({ rows: 31, width: 0, height: 0 });
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(5);
  const [windowS, setWindowS] = useState(10);
  const [ownStep, setOwnStep] = useState<number | null>(null);
  const steps = useMemo(() => bookSteps(tickSize, tickSize * 1_000), [tickSize]);
  const suggested = useMemo(() => storedStep(snapshots, steps) ?? tickSize, [snapshots, steps, tickSize]);
  const step = ownStep !== null && steps.includes(ownStep) ? ownStep : suggested;
  const { rows } = size;
  const snapshotTimes = useMemo(() => snapshots.map((s) => s.ts_ms), [snapshots]);
  const snapshot = snapshots[lastAtOrBefore(snapshotTimes, timeMs)];
  const view = useMemo(
    () => ladderView({ snapshot, trades, icebergs, absorptions, step, timeMs, windowMs: windowS * 1000, rows, offset }),
    [snapshot, trades, icebergs, absorptions, step, timeMs, windowS, rows, offset],
  );
  useBox(boxRef, (width, height) => setSize({ rows: Math.max(9, Math.floor(height / LADDER_ROW) | 1), width, height }));
  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas !== null) paintLadder(canvas, view, stepDecimals(step));
  }, [view, step, size]);

  // Playback advances the tape on every animation frame.
  const timeRef = useRef(timeMs);
  timeRef.current = timeMs;
  useEffect(() => {
    if (!playing) return undefined;
    let frame = 0;
    let last = performance.now();
    const advance = (now: number) => {
      const next = Math.min(endMs, timeRef.current + (now - last) * speed);
      last = now;
      onTime(next);
      if (next >= endMs) {
        setPlaying(false);
        return;
      }
      frame = requestAnimationFrame(advance);
    };
    frame = requestAnimationFrame(advance);
    return () => cancelAnimationFrame(frame);
  }, [playing, speed, endMs, onTime]);

  const onWheel = (event: WheelEvent) => setOffset((o) => o + (event.deltaY < 0 ? 2 : -2));
  return (
    <div className="flex h-full min-h-0 flex-col gap-1.5 text-[13px]">
      <div className="flex h-7 items-center gap-1">
        <button
          type="button"
          data-testid="dom-play"
          aria-label={playing ? 'Pause' : 'Play'}
          className="grid size-7 place-items-center rounded-md text-ink hover:bg-panel-hover"
          onClick={() => {
            if (timeMs >= endMs) onTime(startMs);
            setPlaying((p) => !p);
          }}
        >
          {playing ? <Pause className="size-4" /> : <Play className="size-4" />}
        </button>
        <select aria-label="Playback speed" className="field w-14" value={speed} onChange={(e) => setSpeed(Number(e.target.value) as (typeof SPEEDS)[number])}>
          {SPEEDS.map((s) => (
            <option key={s} value={s}>
              {s}×
            </option>
          ))}
        </select>
        <span data-testid="dom-time" className="tnum ml-1 text-ink-muted">
          {clock(timeMs)}
        </span>
        <span className="flex-1" />
        <select aria-label="Price per row" data-testid="dom-step" className="field tnum" value={step} onChange={(e) => setOwnStep(Number(e.target.value))}>
          {steps.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <TradedWindow value={windowS} onChange={setWindowS} />
        <button type="button" data-testid="dom-centre" aria-label="Centre on the price" title="Centre on the price" className="grid size-7 place-items-center rounded-md text-ink-muted hover:bg-panel-hover hover:text-ink" onClick={() => setOffset(0)}>
          <Crosshair className="size-4" strokeWidth={1.6} />
        </button>
      </div>
      <input
        type="range"
        data-testid="dom-slider"
        aria-label="Tape time"
        className="accent-ink"
        min={startMs}
        max={endMs}
        step={1}
        value={timeMs}
        onChange={(e) => {
          setPlaying(false);
          onTime(Number(e.target.value));
        }}
      />
      <DomColumns />
      <div ref={boxRef} className="min-h-0 flex-1" onWheel={onWheel}>
        <canvas
          ref={canvasRef}
          data-testid="dom-ladder"
          data-best-bid={view.bestBid ?? ''}
          data-best-ask={view.bestAsk ?? ''}
          data-rows={view.rows.length}
          data-step={step}
          data-icebergs={view.rows.filter((r) => r.iceberg !== null).length}
          data-absorption={view.rows.filter((r) => r.absorption !== null).length}
          className="block h-full w-full cursor-pointer"
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            const row = Math.floor((event.clientY - rect.top) / LADDER_ROW);
            setOffset((o) => o + Math.floor(rows / 2) - row);
          }}
        />
      </div>
      <DomFacts facts={ladderFacts(view, snapshot?.bids ?? [], snapshot?.asks ?? [], stepDecimals(tickSize))} icebergs={icebergs.length} absorptions={absorptions.length} />
    </div>
  );
}
