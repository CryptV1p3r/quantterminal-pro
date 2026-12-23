/**
 * Orders and positions on a chart: a line and a label on the price scale for each, and a tag that
 * says what it is, how much, and what it is worth. A line that can move is dragged by its tag, or,
 * with a mouse, anywhere along it; the change is sent when it is let go. Tags are placed whenever the
 * chart paints, so they stay on their lines while it scrolls and zooms.
 */

import { PluginBase } from '@tradingview/lwc-toolkit/plugin-base';
import { LineStyle, type IChartApi, type IPriceLine, type IPrimitivePaneView, type ISeriesApi } from 'lightweight-charts';
import { ArrowUpDown, X } from 'lucide-react';
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type Ref } from 'react';

import type { LiveTap } from '../live/store.ts';
import { dragLines, profitText, qtyText, worthAt, type OrderLine } from '../trade/orders.ts';
import { cn } from '../ui/cn.ts';
import { PALETTE } from '../ui/palette.ts';
import { priceFormatter } from './priceFormat.ts';
import type { ProfitText } from './settings.ts';
import { tagOffsets } from './tagLayout.ts';

/** What the pane's pointer handlers ask of the lines. */
export interface OrderLayerHandle {
  /** The movable line at a height of the price pane. */
  at(y: number, within: number): OrderLine | null;
  grab(line: OrderLine, y: number): void;
  drag(y: number): void;
  /** Lets go where the line is now. */
  drop(): void;
  /** Lets go and puts it back. */
  cancel(): void;
  dragging(): boolean;
}

interface OrderLayerProps {
  ref?: Ref<OrderLayerHandle>;
  chart: IChartApi;
  series: ISeriesApi<'Candlestick'>;
  /** Whether the chart has been taken down, with everything on it. */
  gone: () => boolean;
  lines: readonly OrderLine[];
  busy: ReadonlySet<string>;
  decimals: number;
  /** The market's newest price as the page last saw it; the live series says it sooner. */
  lastPrice: number | null;
  tap: LiveTap | null;
  tapKey: string | null;
  phone: boolean;
  /** How the tags of a position, and of its stop and targets, say what they are worth. */
  profit: { position: ProfitText; exits: ProfitText };
  onMove: (line: OrderLine, price: number, last: number | null) => void;
  onClose: (line: OrderLine) => void;
  /** Turns a position around; without it the tag has no button for that. */
  onReverse?: ((line: OrderLine) => void) | undefined;
  onActivate?: (() => void) | undefined;
}

/** Tells where the chart has room and that it painted: the tags are not part of its canvas. */
class PaintListener extends PluginBase {
  private readonly view: IPrimitivePaneView;

  constructor(onPaint: () => void) {
    super();
    this.view = { zOrder: () => 'top', renderer: () => ({ draw: onPaint }) };
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.view];
  }

  repaint(): void {
    this.requestUpdate();
  }
}

interface Drag {
  line: OrderLine;
  /** From the pointer to the line when it was taken. */
  grip: number;
  price: number;
}

const BUTTON = 'grid w-[22px] place-items-center text-ink-muted hover:bg-edge-strong hover:text-ink phone:w-9';

/** A line says what it is by its colour, the quantity on its tag whether it buys or sells. */
const lineColor = (line: OrderLine): string => (line.part === 'stop' ? PALETTE.down : line.part === 'target' ? PALETTE.up : PALETTE.mark);
const tagColor = (line: OrderLine): string => (line.part === 'stop' || line.part === 'target' ? lineColor(line) : line.side === 'BUY' ? PALETTE.up : PALETTE.down);
/** Room between the tags and the price scale, where the + button is. */
const EDGE_PX = 28;
const TAG_PX = { desk: 22, phone: 32 };
/** The worth of a position follows the market this often. */
const PRICE_MS = 150;

/** The newest price of the chart, live when it streams. */
function useLastPrice(saved: number | null, tap: LiveTap | null, key: string | null): number | null {
  const [ticked, setTicked] = useState<number | null>(null);
  useEffect(() => {
    if (tap === null || key === null) {
      setTicked(null);
      return undefined;
    }
    let timer = 0;
    const read = () => {
      timer = 0;
      setTicked(tap.latest(key)?.close ?? null);
    };
    read();
    const stop = tap.subscribe(key, () => {
      if (timer === 0) timer = window.setTimeout(read, PRICE_MS);
    });
    return () => {
      stop();
      window.clearTimeout(timer);
    };
  }, [tap, key]);
  return ticked ?? saved;
}

export function OrderLayer({ ref, chart, series, gone, lines, busy, decimals, lastPrice, tap, tapKey, phone, profit, onMove, onClose, onReverse, onActivate }: OrderLayerProps) {
  const last = useLastPrice(lastPrice, tap, tapKey);
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const tagsRef = useRef<HTMLDivElement>(null);
  const drawn = useRef(new Map<string, IPriceLine>());
  const listener = useRef<PaintListener | null>(null);
  const shown = useMemo(() => (drag === null ? lines : dragLines(lines, drag.line, drag.price)), [lines, drag]);
  const latest = useRef({ shown, last, decimals, onMove, phone });
  latest.current = { shown, last, decimals, onMove, phone };
  const format = priceFormatter(decimals);

  /** Puts every tag on its line. */
  const place = () => {
    const box = tagsRef.current;
    if (box === null || gone()) return;
    const { width, height } = chart.paneSize(0);
    const edge = chart.priceScale('right').width() + EDGE_PX;
    const tall = latest.current.phone ? TAG_PX.phone : TAG_PX.desk;
    const tags = [...box.children] as HTMLElement[];
    const heights = latest.current.shown.map((line) => {
      const y = series.priceToCoordinate(line.price);
      return y === null || y < 0 || y > height ? null : (y as number);
    });
    const offsets = tagOffsets(tags.map((tag, i) => ({ y: heights[i] ?? null, width: tag.offsetWidth })), tall, width - EDGE_PX);
    tags.forEach((tag, i) => {
      const y = heights[i] ?? null;
      tag.style.visibility = y === null ? 'hidden' : 'visible';
      if (y !== null) tag.style.transform = `translate(${-edge - (offsets[i] ?? 0)}px, ${Math.round(y - tall / 2)}px)`;
    });
  };
  const placeRef = useRef(place);
  placeRef.current = place;

  useEffect(() => {
    const paints = new PaintListener(() => placeRef.current());
    listener.current = paints;
    series.attachPrimitive(paints);
    const known = drawn.current;
    return () => {
      listener.current = null;
      if (gone()) return;
      series.detachPrimitive(paints);
      for (const line of known.values()) series.removePriceLine(line);
      known.clear();
    };
  }, [series]);

  // The lines themselves, kept while their order stays so that dragging one never flickers the rest.
  useEffect(() => {
    if (gone()) return;
    const known = drawn.current;
    const ids = new Set(shown.map((l) => l.id));
    for (const [id, line] of known) {
      if (ids.has(id)) continue;
      series.removePriceLine(line);
      known.delete(id);
    }
    for (const line of shown) {
      const old = known.get(line.id);
      const look = { price: line.price, color: lineColor(line), lineStyle: line.part === 'position' ? LineStyle.Solid : LineStyle.Dashed };
      if (old === undefined) known.set(line.id, series.createPriceLine({ ...look, title: '', lineWidth: 1, axisLabelVisible: true }));
      else old.applyOptions(look);
    }
  }, [shown, series]);
  // A tag that changed its width may cover another before the chart paints again.
  useLayoutEffect(() => placeRef.current());

  const hold = (next: Drag | null) => {
    if ((next === null) !== (dragRef.current === null) && !gone()) chart.applyOptions({ handleScroll: next === null, handleScale: next === null });
    dragRef.current = next;
    setDrag(next);
  };
  const cancel = () => dragRef.current !== null && hold(null);
  // An order that filled or went away under the pointer cannot be moved any more.
  const held = drag === null || lines.some((l) => l.id === drag.line.id && l.movable);
  useEffect(() => {
    if (!held) cancel();
  }, [held]);
  useEffect(() => {
    if (drag === null) return undefined;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      cancel();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [drag === null]);

  const grab = (line: OrderLine, y: number) => {
    const at = series.priceToCoordinate(line.price);
    if (at !== null) hold({ line, grip: at - y, price: line.price });
  };
  const dragTo = (y: number) => {
    const now = dragRef.current;
    if (now === null) return;
    const inside = Math.min(chart.paneSize(0).height - 1, Math.max(1, y + now.grip));
    const price = series.coordinateToPrice(inside);
    if (price !== null) hold({ ...now, price: Number((price as number).toFixed(latest.current.decimals)) });
  };
  const drop = () => {
    const now = dragRef.current;
    if (now === null) return;
    hold(null);
    if (now.price !== Number(now.line.price.toFixed(latest.current.decimals))) latest.current.onMove(now.line, now.price, latest.current.last);
  };
  const at = (y: number, within: number): OrderLine | null => {
    let [best, distance]: [OrderLine | null, number] = [null, within];
    for (const line of latest.current.shown) {
      const own = line.movable && !busy.has(line.id) ? series.priceToCoordinate(line.price) : null;
      if (own !== null && Math.abs(own - y) <= distance) [best, distance] = [line, Math.abs(own - y)];
    }
    return best;
  };
  useImperativeHandle(ref, () => ({ at, grab, drag: dragTo, drop, cancel, dragging: () => dragRef.current !== null }));

  const heightOf = (event: PointerEvent<HTMLElement>): number => event.clientY - (tagsRef.current?.getBoundingClientRect().top ?? 0);
  const onKey = (line: OrderLine) => (event: KeyboardEvent<HTMLElement>) => {
    const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    if (event.key === 'Enter' && dragRef.current !== null) {
      event.preventDefault();
      return drop();
    }
    if (step === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const price = dragRef.current?.price ?? line.price;
    const y = series.priceToCoordinate(price);
    if (y === null) return;
    if (dragRef.current === null) grab(line, y);
    dragTo(y + step * (event.shiftKey ? 10 : 1));
  };

  return (
    <div ref={tagsRef} data-testid="order-tags" className="pointer-events-none absolute inset-0 z-[2] overflow-hidden">
      {shown.map((line) => {
        const waits = busy.has(line.id);
        const movable = line.movable && !waits;
        const at = line.part === 'position' ? (last ?? line.price) : line.price;
        const worth = profitText(line, at, line.part === 'position' ? profit.position : profit.exits);
        const color = tagColor(line);
        return (
          <div
            key={line.id}
            data-testid="order-tag"
            data-line={line.id}
            data-part={line.part}
            data-price={line.price}
            data-busy={waits}
            {...(movable
              ? {
                  role: 'slider',
                  tabIndex: 0,
                  'aria-orientation': 'vertical' as const,
                  'aria-label': `${line.name} ${qtyText(line.qty)}, arrow keys move it, Enter sends it`,
                  'aria-valuenow': line.price,
                  'aria-valuetext': format(line.price),
                }
              : {})}
            className={cn(
              'pointer-events-auto absolute top-0 right-0 flex h-[22px] items-stretch overflow-hidden rounded-[5px] bg-panel-raised text-[12.5px] leading-none whitespace-nowrap shadow-md shadow-black/40 select-none phone:h-8 phone:rounded-lg phone:text-[13.5px]',
              movable ? 'cursor-ns-resize touch-none' : 'cursor-default',
              waits && 'opacity-60',
              drag?.line.id === line.id && 'z-[1] ring-1 ring-ink-faint',
            )}
            style={{ visibility: 'hidden' }}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              onActivate?.();
              if (!movable || (event.target as HTMLElement).closest('button') !== null) return;
              event.preventDefault();
              event.currentTarget.focus({ preventScroll: true });
              event.currentTarget.setPointerCapture(event.pointerId);
              grab(line, heightOf(event));
            }}
            onPointerMove={(event) => event.currentTarget.hasPointerCapture(event.pointerId) && dragTo(heightOf(event))}
            onPointerUp={drop}
            onPointerCancel={cancel}
            onBlur={() => cancel()}
            onKeyDown={movable ? onKey(line) : undefined}
          >
            <span className="tnum flex items-center px-1.5 font-medium text-canvas phone:px-2" style={{ backgroundColor: color }}>
              {qtyText(line.qty)}
            </span>
            <span className="flex items-center px-1.5 text-ink phone:px-2">{line.name}</span>
            {worth !== null && (
              <span data-testid="order-worth" className={cn('tnum flex items-center pr-1.5 phone:pr-2', (worthAt(line, at) ?? 0) >= 0 ? 'text-up' : 'text-down')}>
                {worth}
              </span>
            )}
            {line.part === 'position' && onReverse !== undefined && (
              <button type="button" data-testid="order-reverse" aria-label="Turn the position around" title="Turn the position around" disabled={waits} className={BUTTON} onClick={() => onReverse(line)}>
                <ArrowUpDown className="size-3.5 phone:size-4" />
              </button>
            )}
            {line.closes !== null && (
              <button
                type="button"
                data-testid="order-close"
                aria-label={line.closes === 'cancel' ? 'Cancel the order' : 'Close the position'}
                title={line.closes === 'cancel' ? 'Cancel the order' : 'Close the position'}
                disabled={waits}
                className={BUTTON}
                onClick={() => onClose(line)}
              >
                <X className="size-3.5 phone:size-4" />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
