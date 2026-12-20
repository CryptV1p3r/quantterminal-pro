import type { Absorption, BookSnapshot, Iceberg } from '@quantterminal/quant-wasm';
import type { TradeColumns } from '@quantterminal/sdk';
import { useEffect, useMemo, useRef, useState, type WheelEvent } from 'react';

import { formatSize, ladderView, lastAtOrBefore, type LadderView } from './model.ts';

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

const ROW_PX = 17;
const SPEEDS = [1, 5, 20, 60] as const;
const COLUMNS = { soldW: 0.15, bidW: 0.22, priceW: 0.26, askW: 0.22, boughtW: 0.15 } as const;

const clock = (ms: number) => new Date(ms).toISOString().slice(11, 23);

/** Paints the ladder on a canvas sized for the device's pixel ratio. */
function paint(canvas: HTMLCanvasElement, view: LadderView, decimals: number): void {
  const ctx = canvas.getContext('2d');
  if (ctx === null) return;
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#0f0f0f';
  ctx.fillRect(0, 0, width, height);
  const x = {
    sold: 0,
    bid: width * COLUMNS.soldW,
    price: width * (COLUMNS.soldW + COLUMNS.bidW),
    ask: width * (COLUMNS.soldW + COLUMNS.bidW + COLUMNS.priceW),
    bought: width * (1 - COLUMNS.boughtW),
  };
  const w = { sold: x.bid - x.sold, bid: x.price - x.bid, price: x.ask - x.price, ask: x.bought - x.ask, bought: width - x.bought };
  ctx.font = '11px "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textBaseline = 'middle';
  view.rows.forEach((row, i) => {
    const y = i * ROW_PX;
    const mid = y + ROW_PX / 2;
    const isBestBid = view.bestBid !== null && Math.abs(row.price - view.bestBid) < 1e-9;
    const isBestAsk = view.bestAsk !== null && Math.abs(row.price - view.bestAsk) < 1e-9;
    ctx.fillStyle = i % 2 === 0 ? '#131316' : '#0f0f0f';
    ctx.fillRect(0, y, width, ROW_PX);
    if (row.bid > 0 && view.maxSize > 0) {
      ctx.fillStyle = isBestBid ? 'rgba(38, 166, 154, 0.55)' : 'rgba(38, 166, 154, 0.3)';
      const bw = (row.bid / view.maxSize) * w.bid;
      ctx.fillRect(x.price - bw, y + 1, bw, ROW_PX - 2);
    }
    if (row.ask > 0 && view.maxSize > 0) {
      ctx.fillStyle = isBestAsk ? 'rgba(239, 83, 80, 0.55)' : 'rgba(239, 83, 80, 0.3)';
      ctx.fillRect(x.ask, y + 1, (row.ask / view.maxSize) * w.ask, ROW_PX - 2);
    }
    if (view.maxTraded > 0) {
      if (row.sold > 0) {
        ctx.fillStyle = 'rgba(239, 83, 80, 0.25)';
        const sw = (row.sold / view.maxTraded) * w.sold;
        ctx.fillRect(x.bid - sw, y + 2, sw, ROW_PX - 4);
      }
      if (row.bought > 0) {
        ctx.fillStyle = 'rgba(38, 166, 154, 0.25)';
        ctx.fillRect(x.bought, y + 2, (row.bought / view.maxTraded) * w.bought, ROW_PX - 4);
      }
    }
    if (row.absorption !== null) {
      ctx.strokeStyle = row.absorption.broken_ts_ms === null ? '#ffb74d' : 'rgba(255, 183, 77, 0.45)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x.price + 1, y + 1, w.price - 2, ROW_PX - 2);
    }
    ctx.fillStyle = '#c4c8d0';
    ctx.textAlign = 'right';
    if (row.sold > 0) ctx.fillText(formatSize(row.sold), x.bid - 4, mid);
    if (row.bid > 0) ctx.fillText(formatSize(row.bid), x.price - 4, mid);
    ctx.textAlign = 'left';
    if (row.ask > 0) ctx.fillText(formatSize(row.ask), x.ask + 4, mid);
    if (row.bought > 0) ctx.fillText(formatSize(row.bought), x.bought + 4, mid);
    ctx.textAlign = 'center';
    ctx.fillStyle = isBestBid ? '#4db6ac' : isBestAsk ? '#e57373' : '#8a8f9c';
    ctx.fillText(row.price.toFixed(decimals), x.price + w.price / 2, mid);
    if (row.iceberg !== null) {
      ctx.fillStyle = '#4fc3f7';
      ctx.textAlign = row.iceberg.side === 'bid' ? 'left' : 'right';
      ctx.fillText('◆', row.iceberg.side === 'bid' ? x.bid + 3 : x.bought - 3, mid);
    }
    if (row.absorption !== null) {
      ctx.fillStyle = '#ffb74d';
      ctx.textAlign = 'left';
      ctx.fillText('A', x.price + 4, mid);
    }
  });
  ctx.strokeStyle = '#1e222d';
  ctx.lineWidth = 1;
  for (const edge of [x.bid, x.price, x.ask, x.bought]) {
    ctx.beginPath();
    ctx.moveTo(Math.round(edge) + 0.5, 0);
    ctx.lineTo(Math.round(edge) + 0.5, height);
    ctx.stroke();
  }
}

/**
 * The depth of market ladder at a point of the tape: resting bids and asks from the replayed
 * book, volume traded at each price over the last seconds, live icebergs (◆) and absorption (A,
 * outlined while it holds). Scroll to move through prices, click a row to centre it again, drag
 * the time slider or play the tape at 1–60× (painted on a canvas every animation frame).
 */
export function DomLadder({ snapshots, trades, icebergs, absorptions, tickSize, timeMs, startMs, endMs, onTime }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState(0);
  const [rows, setRows] = useState(31);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(5);
  const [windowS, setWindowS] = useState(10);
  const decimals = Math.max(0, Math.min(10, Math.ceil(-Math.log10(tickSize) - 1e-9)));
  const snapshotTimes = useMemo(() => snapshots.map((s) => s.ts_ms), [snapshots]);
  const snapshot = snapshots[lastAtOrBefore(snapshotTimes, timeMs)];
  const view = useMemo(
    () => ladderView({ snapshot, trades, icebergs, absorptions, tickSize, timeMs, windowMs: windowS * 1000, rows, offset }),
    [snapshot, trades, icebergs, absorptions, tickSize, timeMs, windowS, rows, offset],
  );

  useEffect(() => {
    const wrap = wrapRef.current;
    if (wrap === null) return undefined;
    const observer = new ResizeObserver(() => setRows(Math.max(9, Math.floor(wrap.clientHeight / ROW_PX) | 1)));
    observer.observe(wrap);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas !== null) paint(canvas, view, decimals);
  }, [view, decimals]);

  // Playback advances the tape on every animation frame.
  const timeRef = useRef(timeMs);
  timeRef.current = timeMs;
  useEffect(() => {
    if (!playing) return undefined;
    let frame = 0;
    let last = performance.now();
    const step = (now: number) => {
      const next = Math.min(endMs, timeRef.current + (now - last) * speed);
      last = now;
      onTime(next);
      if (next >= endMs) {
        setPlaying(false);
        return;
      }
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [playing, speed, endMs, onTime]);

  const onWheel = (event: WheelEvent) => setOffset((o) => o + (event.deltaY < 0 ? 2 : -2));
  const spread = view.bestBid !== null && view.bestAsk !== null ? view.bestAsk - view.bestBid : null;
  const depth = (side: 'bids' | 'asks') => (snapshot?.[side] ?? []).slice(0, 10).reduce((sum, l) => sum + l.size, 0);
  const bidDepth = depth('bids');
  const askDepth = depth('asks');
  const liveIcebergs = view.rows.filter((r) => r.iceberg !== null).length;
  const liveAbsorption = view.rows.filter((r) => r.absorption !== null).length;
  return (
    <div className="flex h-full min-h-0 flex-col gap-1 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="dom-play"
          className="rounded border border-panel-edge px-2 py-0.5 hover:bg-panel-edge"
          onClick={() => {
            if (timeMs >= endMs) onTime(startMs);
            setPlaying((p) => !p);
          }}
        >
          {playing ? 'Pause' : 'Play'}
        </button>
        <select aria-label="Playback speed" className="rounded border border-panel-edge bg-panel px-1 py-0.5" value={speed} onChange={(e) => setSpeed(Number(e.target.value) as (typeof SPEEDS)[number])}>
          {SPEEDS.map((s) => (
            <option key={s} value={s}>
              {s}×
            </option>
          ))}
        </select>
        <label className="flex items-center gap-1 text-ink-muted">
          traded over
          <select aria-label="Traded volume window" className="rounded border border-panel-edge bg-panel px-1 py-0.5 text-ink" value={windowS} onChange={(e) => setWindowS(Number(e.target.value))}>
            {[5, 10, 30, 60, 300].map((s) => (
              <option key={s} value={s}>
                {s}s
              </option>
            ))}
          </select>
        </label>
        <button type="button" data-testid="dom-centre" className="rounded border border-panel-edge px-2 py-0.5 hover:bg-panel-edge" onClick={() => setOffset(0)}>
          Centre
        </button>
        <span data-testid="dom-time" className="font-mono text-ink-muted">
          {clock(timeMs)}
        </span>
      </div>
      <input
        type="range"
        data-testid="dom-slider"
        aria-label="Tape time"
        min={startMs}
        max={endMs}
        step={1}
        value={timeMs}
        onChange={(e) => {
          setPlaying(false);
          onTime(Number(e.target.value));
        }}
      />
      <div className="grid grid-cols-5 text-center text-[10px] uppercase tracking-wide text-ink-muted">
        <span>sold</span>
        <span>bids</span>
        <span>price</span>
        <span>asks</span>
        <span>bought</span>
      </div>
      <div ref={wrapRef} className="min-h-0 flex-1" onWheel={onWheel}>
        <canvas
          ref={canvasRef}
          data-testid="dom-ladder"
          data-best-bid={view.bestBid ?? ''}
          data-best-ask={view.bestAsk ?? ''}
          data-rows={view.rows.length}
          data-icebergs={liveIcebergs}
          data-absorption={liveAbsorption}
          className="block h-full w-full cursor-pointer"
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            const row = Math.floor((event.clientY - rect.top) / ROW_PX);
            setOffset((o) => o + Math.floor(rows / 2) - row);
          }}
        />
      </div>
      <div data-testid="dom-stats" className="flex flex-wrap gap-x-3 font-mono text-[11px] text-ink-muted">
        <span>bid {view.bestBid ?? '–'}</span>
        <span>ask {view.bestAsk ?? '–'}</span>
        <span>spread {spread === null ? '–' : spread.toFixed(decimals)}</span>
        <span>
          depth 10: {formatSize(bidDepth)} / {formatSize(askDepth)}
          {bidDepth + askDepth > 0 && ` (${(((bidDepth - askDepth) / (bidDepth + askDepth)) * 100).toFixed(0)}% imbalance)`}
        </span>
        <span className="text-accent">◆ {icebergs.length} icebergs</span>
        <span className="text-[#ffb74d]">A {absorptions.length} absorptions</span>
      </div>
    </div>
  );
}
