import { Bell, BellOff, Pause, Play, Plus, X } from 'lucide-react';

import { priceFormatter } from '../chart/priceFormat.ts';
import { localInput } from '../shell/zonedTime.ts';
import { cn } from '../ui/cn.ts';
import { onPhone } from '../ui/phone.ts';
import { Tip } from '../ui/primitives.tsx';
import { draftOf, type AlertDraft } from './PriceAlertDialog.tsx';
import { alertText, isExpired, needsBars, resumed, type PriceAlert } from './priceAlerts.ts';
import { hindrance, type AlertWorld } from './useAlertWatch.ts';
import { decimalsOf, formatFor, type PriceAlerts } from './usePriceAlerts.ts';

/** The line under an alert: whether it watches, on which bars and until when, and what it saw. */
function stateText(a: PriceAlert, timeZone: string, world: AlertWorld): string {
  const when = (ms: number) => localInput(ms, timeZone).replace('T', ' ');
  if (a.firedAt !== null) {
    const at = a.firedPrice === null ? '' : ` at ${priceFormatter(Math.max(decimalsOf(a.price), decimalsOf(a.firedPrice)))(a.firedPrice)}`;
    return `Reached ${when(a.firedAt)}${at}${a.fires > 1 ? `, ${a.fires} times` : ''}`;
  }
  if (a.active) {
    const bars = !needsBars(a) || a.timeframe === null ? '' : a.atClose ? ` at the close of each ${a.timeframe} bar` : ` on ${a.timeframe} bars`;
    return hindrance(a, world) ?? `Watching${bars}${a.expiresAt === null ? '' : ` until ${when(a.expiresAt)}`}`;
  }
  return a.expiresAt !== null && isExpired(a, Date.now()) ? `Ended ${when(a.expiresAt)}` : 'Paused';
}

interface PriceAlertListProps {
  book: PriceAlerts;
  world: AlertWorld;
  timeZone: string;
  /** The market a new alert would watch, and its price. */
  current: { instrument: string; price: number } | null;
  onEdit: (draft: AlertDraft) => void;
  onSelect: (instrument: string) => void;
}

/** The price alerts of this browser, newest first. */
export function PriceAlertList({ book, world, timeZone, current, onEdit, onSelect }: PriceAlertListProps) {
  const ICON = 'grid size-7 place-items-center rounded-md text-ink-muted hover:bg-edge-strong hover:text-ink';
  return (
    <section data-testid="price-alerts" className="flex shrink-0 flex-col gap-1 px-3 pt-1 pb-2">
      <header className="flex h-8 items-center gap-2">
        <h3 className="flex-1 text-[14px] font-medium">Chart alerts</h3>
        <button
          type="button"
          data-testid="price-alert-new"
          disabled={current === null}
          className="flex h-7 items-center gap-1 rounded-md bg-panel-raised px-2 text-[13px] hover:bg-panel-hover disabled:opacity-40"
          onClick={() => current !== null && onEdit({ id: null, ...current, last: current.price })}
        >
          <Plus className="size-3.5" />
          New
        </button>
      </header>
      {book.alerts.length === 0 && <p className="pb-1 text-[13px] text-ink-muted">None yet. {onPhone() ? 'Hold a finger on the chart, then tap the plus beside its price scale,' : 'Right-click a chart, or use the plus beside its price scale,'} to be told when a price is reached. A drawing and an indicator have alerts in their own menus.</p>}
      <ul className="flex max-h-56 flex-col gap-1 overflow-y-auto">
        {book.alerts.map((a) => (
          <li key={a.id} data-testid="price-alert" data-active={a.active} data-fires={a.fires} className="group flex items-center gap-2 rounded-lg bg-panel-raised py-1 pr-1 pl-2.5 text-[13.5px]">
            {a.active ? <Bell className="size-3.5 shrink-0 text-ink-muted" /> : <BellOff className="size-3.5 shrink-0 text-ink-faint" />}
            <button type="button" className="min-w-0 flex-1 text-left" onClick={() => onSelect(a.instrument)} onDoubleClick={() => onEdit(draftOf(a))}>
              <span className={cn('block truncate', !a.active && 'text-ink-muted')}>{alertText(a, formatFor(a))}</span>
              <span className="block truncate text-[13px] text-ink-faint">{stateText(a, timeZone, world)}</span>
            </button>
            <button type="button" className="h-7 rounded-md px-2 text-[13px] text-ink-muted hover:bg-edge-strong hover:text-ink" onClick={() => onEdit(draftOf(a))}>
              Edit
            </button>
            <Tip label={a.active ? 'Pause' : 'Watch again'}>
              <button type="button" data-testid="price-alert-toggle" aria-label={a.active ? 'Pause alert' : 'Watch again'} className={ICON} onClick={() => book.update(a.id, a.active ? { active: false } : resumed(a, Date.now()))}>
                {a.active ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
              </button>
            </Tip>
            <Tip label="Remove">
              <button type="button" data-testid="price-alert-remove" aria-label="Remove alert" className={ICON} onClick={() => book.remove(a.id)}>
                <X className="size-3.5" />
              </button>
            </Tip>
          </li>
        ))}
      </ul>
    </section>
  );
}
