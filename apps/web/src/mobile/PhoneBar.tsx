import { ArrowDownUp, Ellipsis, PencilLine } from 'lucide-react';
import { useRef, type PointerEvent } from 'react';

import { PairMark } from '../coins/PairMark.tsx';
import type { ChartTool } from '../drawings/model.ts';
import { intervalLabel } from '../shell/intervalGroups.ts';
import { ToolIcon } from '../shell/toolIcons.tsx';
import { cn } from '../ui/cn.ts';

/** A swipe this far along the symbol goes to the next one. */
const SWIPE_PX = 44;
/** A finger that moves less is tapping. */
const SLIP_PX = 8;

const PILL = 'flex h-[51px] shrink-0 items-center rounded-full bg-canvas short:h-[40px]';
const ROUND = 'grid h-full w-[54px] place-items-center rounded-full text-ink active:bg-panel-hover disabled:text-ink-faint aria-pressed:text-mark max-[389px]:w-[46px] short:w-[48px]';

interface PhoneBarProps {
  instrument: string | null;
  timeframe: string | null;
  tool: ChartTool | null;
  canDraw: boolean;
  onSymbol: () => void;
  onInterval: () => void;
  /** A swipe along the symbol: the next (1) or the previous (-1) market. */
  onStep: (step: 1 | -1) => void;
  onDraw: () => void;
  onTrade: () => void;
  onMore: () => void;
}

/** The two bars under the chart, in reach of a thumb: what is charted, and what to do with it. */
export function PhoneBar({ instrument, timeframe, tool, canDraw, onSymbol, onInterval, onStep, onDraw, onTrade, onMore }: PhoneBarProps) {
  const pill = useRef<HTMLDivElement>(null);
  const press = useRef<{ x: number; y: number } | null>(null);
  /** The click that follows a swipe belongs to the swipe. */
  const swiped = useRef(false);
  const slide = (x: number, settle: boolean) => {
    if (pill.current === null) return;
    pill.current.style.transition = settle ? 'transform 180ms ease-out' : 'none';
    pill.current.style.transform = x === 0 ? '' : `translateX(${x}px)`;
  };
  const end = (e: PointerEvent, cancelled: boolean) => {
    const from = press.current;
    press.current = null;
    if (from === null) return;
    slide(0, true);
    const by = e.clientX - from.x;
    if (!cancelled && Math.abs(by) >= SWIPE_PX) onStep(by < 0 ? 1 : -1);
  };
  const tap = (run: () => void) => () => {
    if (!swiped.current) run();
  };
  return (
    <nav aria-label="Chart" className="shrink-0" style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
      <div className="flex h-[74px] items-center justify-between gap-2 overflow-hidden px-3 max-[389px]:px-2 short:h-[50px]">
        <div
          ref={pill}
          className={cn(PILL, 'min-w-0 shrink touch-none')}
          onPointerDown={(e) => {
            press.current = { x: e.clientX, y: e.clientY };
            swiped.current = false;
          }}
          onPointerMove={(e) => {
            const from = press.current;
            if (from === null) return;
            const by = e.clientX - from.x;
            if (!swiped.current && Math.abs(by) < SLIP_PX) return;
            swiped.current = true;
            // It gives way under the finger, and less the farther it goes.
            slide(Math.sign(by) * Math.min(28, Math.abs(by) * 0.45), false);
          }}
          onPointerUp={(e) => end(e, false)}
          onPointerCancel={(e) => end(e, true)}
          onPointerLeave={(e) => end(e, false)}
        >
          <button
            type="button"
            data-testid="phone-symbol"
            data-instrument={instrument ?? ''}
            aria-label={instrument === null ? 'Pick a symbol' : `${instrument.split('@')[0]}, change symbol`}
            className="flex h-full min-w-0 items-center gap-2.5 rounded-full pr-2 pl-2 text-[17px] max-[389px]:gap-2 max-[389px]:pr-1 max-[389px]:text-[16px] text-ink active:bg-panel-hover short:pl-1.5 short:text-[15px]"
            onClick={tap(onSymbol)}
          >
            {instrument !== null && <PairMark instrument={instrument} size={36} className="short:scale-80" />}
            <span className={cn('truncate', instrument === null && 'pl-3')}>{instrument === null ? 'Pick a symbol' : instrument.split('@')[0]}</span>
          </button>
          <button
            type="button"
            data-testid="phone-interval"
            data-timeframe={timeframe ?? ''}
            aria-label={`Interval ${timeframe ?? 'not set'}, change it`}
            disabled={timeframe === null}
            className="tnum h-full min-w-[50px] shrink-0 rounded-full pr-4 pl-3 text-[17px] text-ink max-[389px]:min-w-0 max-[389px]:pr-3.5 max-[389px]:pl-2 max-[389px]:text-[16px] active:bg-panel-hover disabled:hidden short:text-[15px]"
            onClick={tap(onInterval)}
          >
            {timeframe !== null && intervalLabel(timeframe)}
          </button>
        </div>
        <div className={cn(PILL, 'px-1')}>
          <button type="button" data-testid="phone-draw" data-tool={tool ?? ''} aria-label="Draw" aria-pressed={tool !== null} disabled={!canDraw} className={ROUND} onClick={onDraw}>
            {tool === null ? <PencilLine className="size-[23px]" strokeWidth={1.6} /> : <ToolIcon tool={tool} className="size-[25px]" />}
          </button>
          <button type="button" data-testid="phone-trade" aria-label="Trade" className={ROUND} onClick={onTrade}>
            <ArrowDownUp className="size-[23px]" strokeWidth={1.6} />
          </button>
          <button type="button" data-testid="phone-more" aria-label="All tools" className={ROUND} onClick={onMore}>
            <Ellipsis className="size-[26px]" strokeWidth={1.8} />
          </button>
        </div>
      </div>
    </nav>
  );
}
