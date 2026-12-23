import { Bell, BellOff, Pause, Play, Plus, X } from 'lucide-react';
import { useState } from 'react';

import { PairMark } from '../coins/PairMark.tsx';
import { cn } from '../ui/cn.ts';
import { onPhone } from '../ui/phone.ts';
import { localInput, zonedTime } from '../shell/zonedTime.ts';
import { Dialog, DialogContent, Tip } from '../ui/primitives.tsx';
import { FIELD, FieldRow, SwitchRow } from '../ui/style.tsx';
import { chime } from './chime.ts';
import { CONDITIONS, CONDITION_LABELS, alertText, isChannel, isComplete, isExpired, isMove, resumed, type Condition, type PriceAlert, type Watch } from './priceAlerts.ts';
import { decimalsOf, formatFor, type NewAlert, type PriceAlerts } from './usePriceAlerts.ts';

export interface AlertDraft extends Partial<NewAlert> {
  /** The alert being changed, or `null` for a new one. */
  id: string | null;
  instrument: string;
  price: number;
  /** The market's price now, which moves are measured from. */
  last?: number;
}

const DAY_MS = 86_400_000;
/** How long an alert watches; `date` asks for one. */
const ENDS = [
  { id: 'never', label: 'Until I stop it', days: 0 },
  { id: 'day', label: 'For a day', days: 1 },
  { id: 'week', label: 'For a week', days: 7 },
  { id: 'month', label: 'For 30 days', days: 30 },
  { id: 'date', label: 'Until a date', days: 0 },
] as const;
type EndId = (typeof ENDS)[number]['id'];

const GROUPS: readonly { label: string; conditions: readonly Condition[] }[] = [
  { label: 'A price', conditions: CONDITIONS.filter((c) => !isChannel(c) && !isMove(c)) },
  { label: 'A price channel', conditions: CONDITIONS.filter(isChannel) },
  { label: 'A move in percent', conditions: CONDITIONS.filter(isMove) },
];

const read = (text: string): number => (text.trim() === '' ? Number.NaN : Number(text));
/** `value` with as many decimals as `like`, two at least. */
const written = (value: number, like: number): string => String(Number(value.toFixed(decimalsOf(like))));

interface PriceAlertDialogProps {
  draft: AlertDraft;
  timeZone: string;
  onSave: (alert: NewAlert) => void;
  onClose: () => void;
}

/** New or changed price alert: what to watch for, how often and how long, and what the notice says. */
export function PriceAlertDialog({ draft, timeZone, onSave, onClose }: PriceAlertDialogProps) {
  const [condition, setCondition] = useState<Condition>(draft.condition ?? 'crossing');
  const [price, setPrice] = useState(String(draft.price));
  const [price2, setPrice2] = useState(() => (draft.price2 == null ? written(draft.price + Math.abs(draft.price) * 0.01, draft.price) : String(draft.price2)));
  const [percent, setPercent] = useState(String(draft.percent ?? 2));
  const [once, setOnce] = useState(draft.once ?? true);
  const [sound, setSound] = useState(draft.sound ?? true);
  const [message, setMessage] = useState(draft.message ?? '');
  const [end, setEnd] = useState<EndId>(draft.expiresAt == null ? 'never' : 'date');
  const [endText, setEndText] = useState(() => localInput(draft.expiresAt ?? Date.now() + 7 * DAY_MS, timeZone));
  const [permission, setPermission] = useState(() => (typeof Notification === 'undefined' ? 'unsupported' : Notification.permission));
  const watch: Watch = { condition, price: read(price), price2: isChannel(condition) ? read(price2) : null, percent: isMove(condition) ? read(percent) : null };
  const endAt = end === 'date' ? zonedTime(endText, timeZone) : null;
  const problem = !isComplete(watch)
    ? isChannel(condition)
      ? 'Enter two different prices'
      : isMove(condition)
        ? 'Enter a percentage and a price above zero'
        : 'Enter a price'
    : end === 'date' && (endAt === null || endAt <= Date.now())
      ? 'Enter an end in the future'
      : null;
  const preview = isComplete(watch) ? alertText({ instrument: draft.instrument, ...watch, message: '' }, formatFor(watch)) : '';
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent title={draft.id === null ? 'New price alert' : 'Edit price alert'} dim={false} data-testid="price-alert-dialog" className="w-[min(420px,calc(100vw-2rem))]">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (problem !== null) return;
            const days = ENDS.find((x) => x.id === end)?.days ?? 0;
            onSave({ instrument: draft.instrument, ...watch, once, sound, expiresAt: end === 'date' ? endAt : days === 0 ? null : Date.now() + days * DAY_MS, message: message.trim() });
            onClose();
          }}
        >
          <div className="px-2 pb-1">
            <FieldRow label="Market">
              <span className="flex items-center gap-2">
                <PairMark instrument={draft.instrument} size={18} />
                {draft.instrument.split('@')[0]}
              </span>
            </FieldRow>
            <FieldRow label="When it">
              <select
                aria-label="Condition"
                data-testid="price-alert-condition"
                className={cn(FIELD, 'w-60')}
                value={condition}
                onChange={(e) => {
                  const next = e.target.value as Condition;
                  // A new move starts from the market, not from the level the pointer was at.
                  if (draft.id === null && draft.last !== undefined && isMove(next) !== isMove(condition)) setPrice(String(isMove(next) ? draft.last : draft.price));
                  setCondition(next);
                }}
              >
                {GROUPS.map((group) => (
                  <optgroup key={group.label} label={group.label}>
                    {group.conditions.map((c) => (
                      <option key={c} value={c}>
                        {CONDITION_LABELS[c]}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </FieldRow>
            {isMove(condition) && (
              <FieldRow label="By">
                <span className="flex w-60 items-center gap-2">
                  <input aria-label="Percent" data-testid="price-alert-percent" inputMode="decimal" className={cn(FIELD, 'tnum min-w-0 flex-1')} value={percent} onChange={(e) => setPercent(e.target.value)} />
                  <span className="text-ink-muted">%</span>
                </span>
              </FieldRow>
            )}
            <FieldRow label={isMove(condition) ? 'From the price' : isChannel(condition) ? 'Between' : 'Price'}>
              <span className="flex w-60 items-center gap-2">
                <input aria-label="Price" data-testid="price-alert-price" inputMode="decimal" autoFocus className={cn(FIELD, 'tnum min-w-0 flex-1')} value={price} onChange={(e) => setPrice(e.target.value)} />
                {isChannel(condition) && (
                  <>
                    <span className="text-ink-muted">and</span>
                    <input aria-label="Other price" data-testid="price-alert-price2" inputMode="decimal" className={cn(FIELD, 'tnum min-w-0 flex-1')} value={price2} onChange={(e) => setPrice2(e.target.value)} />
                  </>
                )}
              </span>
            </FieldRow>
            <SwitchRow
              label="Every time"
              hint={once ? 'It stops after the first notice' : isMove(condition) ? 'After each notice the next move is measured from there' : 'It keeps watching after each notice'}
              on={!once}
              onChange={(every) => setOnce(!every)}
              testId="price-alert-every"
            />
            <FieldRow label="Watch">
              <select aria-label="How long" data-testid="price-alert-end" className={cn(FIELD, 'w-60')} value={end} onChange={(e) => setEnd(e.target.value as EndId)}>
                {ENDS.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.label}
                  </option>
                ))}
              </select>
            </FieldRow>
            {end === 'date' && (
              <FieldRow label="End">
                <input type="datetime-local" aria-label="End" data-testid="price-alert-end-date" className={cn(FIELD, 'tnum w-60')} value={endText} onChange={(e) => setEndText(e.target.value)} />
              </FieldRow>
            )}
            <FieldRow label="Message">
              <input aria-label="Message" data-testid="price-alert-message" className={cn(FIELD, 'w-60')} placeholder={preview} maxLength={200} value={message} onChange={(e) => setMessage(e.target.value)} />
            </FieldRow>
            <SwitchRow
              label="Sound"
              on={sound}
              onChange={(on) => {
                setSound(on);
                if (on) chime();
              }}
              testId="price-alert-sound"
            />
            {permission === 'default' && (
              <button type="button" className="mx-2 mt-1 h-7 rounded-md bg-panel-hover px-2.5 text-[13px] hover:bg-edge-strong" onClick={() => void Notification.requestPermission().then(setPermission)}>
                Also show it outside this tab
              </button>
            )}
            <p className="px-2 pt-2 text-[13px] text-ink-faint">Price alerts are watched while this page is open. A smart alert on the OMS works with the page closed.</p>
          </div>
          <div className="flex h-13 items-center justify-end gap-2 px-4">
            {problem !== null && (
              <span role="alert" className="mr-auto text-[13px] text-ink-muted">
                {problem}
              </span>
            )}
            <button type="button" className="h-8 rounded-md bg-panel-hover px-3 text-[14px] hover:bg-edge-strong" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" data-testid="price-alert-save" disabled={problem !== null} className="h-8 rounded-md bg-ink px-3.5 text-[14px] font-medium text-canvas hover:bg-accent-strong disabled:opacity-40">
              {draft.id === null ? 'Create alert' : 'Save changes'}
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The line under an alert: whether it watches, until when, and what it saw. */
function stateText(a: PriceAlert, timeZone: string): string {
  const when = (ms: number) => localInput(ms, timeZone).replace('T', ' ');
  if (a.firedAt !== null) {
    const at = a.firedPrice === null ? '' : ` at ${formatFor(a)(a.firedPrice)}`;
    return `Reached ${when(a.firedAt)}${at}${a.fires > 1 ? `, ${a.fires} times` : ''}`;
  }
  if (a.active) return a.expiresAt === null ? 'Watching' : `Watching until ${when(a.expiresAt)}`;
  return a.expiresAt !== null && isExpired(a, Date.now()) ? `Ended ${when(a.expiresAt)}` : 'Paused';
}

interface PriceAlertListProps {
  book: PriceAlerts;
  timeZone: string;
  /** The market a new alert would watch, and its price. */
  current: { instrument: string; price: number } | null;
  onEdit: (draft: AlertDraft) => void;
  onSelect: (instrument: string) => void;
}

/** The price alerts of this browser, newest first. */
export function PriceAlertList({ book, timeZone, current, onEdit, onSelect }: PriceAlertListProps) {
  const ICON = 'grid size-7 place-items-center rounded-md text-ink-muted hover:bg-edge-strong hover:text-ink';
  return (
    <section data-testid="price-alerts" className="flex shrink-0 flex-col gap-1 px-3 pt-1 pb-2">
      <header className="flex h-8 items-center gap-2">
        <h3 className="flex-1 text-[14px] font-medium">Price alerts</h3>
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
      {book.alerts.length === 0 && <p className="pb-1 text-[13px] text-ink-muted">None yet. {onPhone() ? 'Hold a finger on the chart, then tap the plus beside its price scale,' : 'Right-click a chart, or use the plus beside its price scale,'} to be told when a price is reached.</p>}
      <ul className="flex max-h-56 flex-col gap-1 overflow-y-auto">
        {book.alerts.map((a) => (
          <li key={a.id} data-testid="price-alert" data-active={a.active} data-fires={a.fires} className="group flex items-center gap-2 rounded-lg bg-panel-raised py-1 pr-1 pl-2.5 text-[13.5px]">
            {a.active ? <Bell className="size-3.5 shrink-0 text-ink-muted" /> : <BellOff className="size-3.5 shrink-0 text-ink-faint" />}
            <button type="button" className="min-w-0 flex-1 text-left" onClick={() => onSelect(a.instrument)} onDoubleClick={() => onEdit(draftOf(a))}>
              <span className={cn('block truncate', !a.active && 'text-ink-muted')}>{alertText(a, formatFor(a))}</span>
              <span className="block truncate text-[13px] text-ink-faint">{stateText(a, timeZone)}</span>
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

export const draftOf = ({ id, instrument, condition, price, price2, percent, once, sound, expiresAt, message }: PriceAlert): AlertDraft => ({ id, instrument, condition, price, price2, percent, once, sound, expiresAt, message });
