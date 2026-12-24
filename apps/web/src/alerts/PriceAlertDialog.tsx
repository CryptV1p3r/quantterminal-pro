/** The dialog of a price alert: what to watch for, on which bars, how often and how long, and what the notice says. */

import { Plus, X } from 'lucide-react';
import { useState } from 'react';

import { PairMark } from '../coins/PairMark.tsx';
import { localInput, zonedTime } from '../shell/zonedTime.ts';
import { cn } from '../ui/cn.ts';
import { Dialog, DialogContent, Tip } from '../ui/primitives.tsx';
import { FIELD, FieldRow, SwitchRow } from '../ui/style.tsx';
import { chime } from './chime.ts';
import { refKey, type AlertOptions, type DrawingOption, type IndicatorOption } from './options.ts';
import { CONDITIONS, CONDITION_LABELS, MAX_MORE, alertText, isChannel, isComplete, isMove, isPlain, needsBars, type Clause, type Condition, type PriceAlert } from './priceAlerts.ts';
import { decimalsOf, formatFor, type NewAlert } from './usePriceAlerts.ts';

export interface AlertDraft extends Partial<NewAlert> {
  /** The alert being changed, or `null` for a new one. */
  id: string | null;
  instrument: string;
  price: number;
  /** The market's price now, which moves are measured from. */
  last?: number;
}

/** An alert as the dialog opens on it. */
export const draftOf = ({ id, active: _active, createdAt: _createdAt, firedAt: _firedAt, firedPrice: _firedPrice, fires: _fires, ...alert }: PriceAlert): AlertDraft => ({ id, ...alert });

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

const LINES = CONDITIONS.filter((c) => !isChannel(c) && !isMove(c));
const CHANNELS = CONDITIONS.filter(isChannel);
const MOVES = CONDITIONS.filter(isMove);

/** A condition while it is typed. */
interface ClauseText {
  source: Clause['source'];
  condition: Condition;
  against: Clause['against'];
  price: string;
  price2: string;
  percent: string;
}

const read = (text: string): number => (text.trim() === '' ? Number.NaN : Number(text));
/** `value` with as many decimals as `like`, two at least. */
const written = (value: number, like: number): string => String(Number(value.toFixed(decimalsOf(like))));

function textOf({ source = null, condition = 'crossing', against = null, price, price2, percent }: Partial<Clause> & { price: number }): ClauseText {
  return { source, condition, against, price: String(price), price2: price2 == null ? written(price + Math.abs(price) * 0.01, price) : String(price2), percent: String(percent ?? 2) };
}

function clauseOf({ source, condition, against, price, price2, percent }: ClauseText): Clause {
  const level = read(price);
  return {
    source,
    condition,
    against,
    // Next to a line the number only says how prices are written.
    price: against !== null && !Number.isFinite(level) ? 0 : level,
    price2: isChannel(condition) && against === null ? read(price2) : null,
    percent: isMove(condition) ? read(percent) : null,
  };
}

function problemOf(clause: Clause): string | null {
  if (isComplete(clause)) return null;
  if (isChannel(clause.condition)) return 'Enter two different levels';
  return isMove(clause.condition) ? 'Enter a percentage and a price above zero' : 'Enter a level';
}

interface ClauseFieldsProps {
  value: ClauseText;
  /** Place among the conditions of the alert. */
  nth: number;
  options: AlertOptions;
  /** The price a condition on the market starts from, and the market's price now. */
  start: number;
  last: number | undefined;
  onChange: (value: ClauseText) => void;
}

const PRICE = 'price';
const VALUE = 'value';

/** The rows of one condition. Without indicators or drawings to choose from, it is a price and a level. */
function ClauseFields({ value, nth, options, start, last, onChange }: ClauseFieldsProps) {
  const { source, condition, against } = value;
  const id = (name: string) => `price-alert-${name}${nth === 0 ? '' : `-${nth}`}`;
  const channel = isChannel(condition);
  const move = isMove(condition);
  // What the alert watches stays a choice when it is no longer on the chart.
  const kept = <T extends { key: string }>(list: readonly T[], ref: Clause['against'], make: (key: string) => T): readonly T[] => {
    if (ref === null) return list;
    const key = refKey(ref);
    return list.some((o) => o.key === key) ? list : [...list, make(key)];
  };
  const own = (ref: Clause['against'], key: string) => ({ key, label: ref?.name ?? '' });
  const sources = kept<Pick<IndicatorOption, 'key' | 'label'>>(options.indicators, source, (key) => own(source, key));
  const drawn: readonly DrawingOption[] = channel ? options.zones : options.lines;
  const drawings = kept<Pick<DrawingOption, 'key' | 'label'>>(drawn, against?.kind === 'drawing' ? against : null, (key) => own(against, key));
  // An indicator is not compared with itself.
  const others = channel ? [] : kept<Pick<IndicatorOption, 'key' | 'label'>>(options.indicators, against?.kind === 'indicator' ? against : null, (key) => own(against, key)).filter((o) => source === null || o.key !== refKey(source));
  const levelOf = (key: string) => options.indicators.find((o) => o.key === key);

  const setSource = (key: string) => {
    if (key === PRICE) return onChange({ ...value, source: null, ...(source === null ? {} : { ...levels(start), against: against?.kind === 'drawing' ? null : against }) });
    const next = levelOf(key);
    if (next === undefined) return;
    onChange({
      ...value,
      source: next.ref,
      condition: move ? 'crossing' : condition,
      // An indicator on its own scale has nothing to do with lines on the price.
      against: against?.kind === 'drawing' && !next.onPrice ? null : against !== null && refKey(against) === key ? null : against,
      ...levels(next.start ?? 0),
    });
  };
  const setCondition = (next: Condition) => {
    // A new move starts from the market, not from the level the pointer was at.
    const moved = last !== undefined && isMove(next) !== move ? { price: String(isMove(next) ? last : start) } : {};
    // Areas have two edges, everything else one line.
    const fits = against === null || (isChannel(next) === channel && !isMove(next));
    onChange({ ...value, condition: next, ...moved, against: fits ? against : null });
  };
  const setAgainst = (key: string) => {
    const ref = key === VALUE ? null : (drawn.find((o) => o.key === key)?.ref ?? levelOf(key)?.ref);
    if (ref !== undefined) onChange({ ...value, against: ref });
  };
  const number = (field: 'price' | 'price2' | 'percent', label: string, focus = false) => (
    <input
      aria-label={label}
      data-testid={id(field)}
      inputMode="decimal"
      autoFocus={focus}
      className={cn(FIELD, 'tnum min-w-0 flex-1')}
      value={value[field]}
      onChange={(e) => onChange({ ...value, [field]: e.target.value })}
    />
  );
  const choice = (o: { key: string; label: string }) => (
    <option key={o.key} value={o.key}>
      {o.label}
    </option>
  );
  const group = (label: string, list: readonly Condition[]) => (
    <optgroup label={label}>
      {list.map((c) => (
        <option key={c} value={c}>
          {CONDITION_LABELS[c]}
        </option>
      ))}
    </optgroup>
  );
  return (
    <>
      {sources.length > 0 && (
        <FieldRow label="Watch">
          <select aria-label="Watch" data-testid={id('source')} className={cn(FIELD, 'w-60')} value={source === null ? PRICE : refKey(source)} onChange={(e) => setSource(e.target.value)}>
            <option value={PRICE}>The price</option>
            <optgroup label="Indicators">{sources.map(choice)}</optgroup>
          </select>
        </FieldRow>
      )}
      <FieldRow label="When it">
        <select aria-label="Condition" data-testid={id('condition')} className={cn(FIELD, 'w-60')} value={condition} onChange={(e) => setCondition(e.target.value as Condition)}>
          {group('A line', LINES)}
          {group('A channel', CHANNELS)}
          {source === null && nth === 0 && group('A move in percent', MOVES)}
        </select>
      </FieldRow>
      {!move && drawings.length + others.length > 0 && (
        <FieldRow label={channel ? 'Channel' : 'Line or level'}>
          <select aria-label={channel ? 'Channel' : 'Line or level'} data-testid={id('against')} className={cn(FIELD, 'w-60')} value={against === null ? VALUE : refKey(against)} onChange={(e) => setAgainst(e.target.value)}>
            <option value={VALUE}>{channel ? 'Two levels I enter' : 'A level I enter'}</option>
            {drawings.length > 0 && <optgroup label="Drawings">{drawings.map(choice)}</optgroup>}
            {others.length > 0 && <optgroup label="Indicators">{others.map(choice)}</optgroup>}
          </select>
        </FieldRow>
      )}
      {move && (
        <FieldRow label="By">
          <span className="flex w-60 items-center gap-2">
            {number('percent', 'Percent')}
            <span className="text-ink-muted">%</span>
          </span>
        </FieldRow>
      )}
      {against === null && (
        <FieldRow label={move ? 'From the price' : channel ? 'Between' : source === null ? 'Price' : 'Level'}>
          <span className="flex w-60 items-center gap-2">
            {number('price', source === null ? 'Price' : 'Level', nth === 0)}
            {channel && (
              <>
                <span className="text-ink-muted">and</span>
                {number('price2', source === null ? 'Other price' : 'Other level')}
              </>
            )}
          </span>
        </FieldRow>
      )}
    </>
  );
}

/** The two levels a condition starts from. */
const levels = (price: number): Pick<ClauseText, 'price' | 'price2'> => {
  const { price: one, price2: two } = textOf({ price });
  return { price: one, price2: two };
};

type Moment = 'now' | 'close';

interface PriceAlertDialogProps {
  draft: AlertDraft;
  options: AlertOptions;
  timeZone: string;
  onSave: (alert: NewAlert) => void;
  onClose: () => void;
}

export function PriceAlertDialog({ draft, options, timeZone, onSave, onClose }: PriceAlertDialogProps) {
  const [clauses, setClauses] = useState<readonly ClauseText[]>(() => [textOf(draft), ...(draft.more ?? []).map(textOf)]);
  /** `null` until the user chooses. */
  const [chosen, setChosen] = useState<Moment | null>(draft.atClose === undefined ? null : draft.atClose ? 'close' : 'now');
  const [timeframe, setTimeframe] = useState(draft.timeframe ?? options.timeframe);
  const [once, setOnce] = useState(draft.once ?? true);
  const [sound, setSound] = useState(draft.sound ?? true);
  const [message, setMessage] = useState(draft.message ?? '');
  const [end, setEnd] = useState<EndId>(draft.expiresAt == null ? 'never' : 'date');
  const [endText, setEndText] = useState(() => localInput(draft.expiresAt ?? Date.now() + 7 * DAY_MS, timeZone));
  const [permission, setPermission] = useState(() => (typeof Notification === 'undefined' ? 'unsupported' : Notification.permission));

  const asked = clauses.map(clauseOf);
  const [first = clauseOf(textOf(draft)), ...more] = asked;
  // Indicators jump about while a bar is still forming: what they say counts at its close, unless the user wants it sooner.
  const moment = chosen ?? (more.length > 0 || !isPlain(first) ? 'close' : 'now');
  const watch = { ...first, more, atClose: moment === 'close' };
  const onBars = needsBars(watch);
  const kept = onBars || first.against !== null ? timeframe : null;
  const start = draft.source == null ? draft.price : (draft.last ?? draft.price);
  const moves = isMove(first.condition);

  const endAt = end === 'date' ? zonedTime(endText, timeZone) : null;
  const problem =
    asked.map(problemOf).find((p) => p !== null) ??
    ((onBars || first.against !== null) && timeframe === null ? 'Open the market on a chart first' : null) ??
    (end === 'date' && (endAt === null || endAt <= Date.now()) ? 'Enter an end in the future' : null);
  const preview = asked.every((c) => isComplete(c)) ? alertText({ instrument: draft.instrument, ...watch, message: '' }, formatFor(watch)) : '';
  const change = (nth: number, value: ClauseText) => setClauses((list) => list.map((c, i) => (i === nth ? value : c)));
  const intervals = timeframe === null || options.intervals.includes(timeframe) ? options.intervals : [timeframe, ...options.intervals];

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent title={draft.id === null ? 'New alert' : 'Edit alert'} dim={false} data-testid="price-alert-dialog" className="w-[min(430px,calc(100vw-2rem))]">
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(e) => {
            e.preventDefault();
            if (problem !== null) return;
            const days = ENDS.find((x) => x.id === end)?.days ?? 0;
            onSave({ instrument: draft.instrument, ...watch, timeframe: kept, once, sound, expiresAt: end === 'date' ? endAt : days === 0 ? null : Date.now() + days * DAY_MS, message: message.trim() });
            onClose();
          }}
        >
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-1">
            <FieldRow label="Market">
              <span className="flex items-center gap-2">
                <PairMark instrument={draft.instrument} size={18} />
                {draft.instrument.split('@')[0]}
              </span>
            </FieldRow>
            {clauses.map((clause, i) => (
              // Conditions have no identity but their place.
              <div key={i} data-testid="price-alert-clause" className={cn(i > 0 && 'mt-1 border-t border-panel-edge pt-1')}>
                {i > 0 && (
                  <div className="flex h-8 items-center justify-between pr-0.5 pl-2 text-[13px] text-ink-muted">
                    And on the same bar
                    <Tip label="Remove this condition">
                      <button
                        type="button"
                        data-testid={`price-alert-drop-${i}`}
                        aria-label="Remove this condition"
                        className="grid size-7 place-items-center rounded-md hover:bg-panel-hover hover:text-ink"
                        onClick={() => setClauses((list) => list.filter((_, k) => k !== i))}
                      >
                        <X className="size-3.5" />
                      </button>
                    </Tip>
                  </div>
                )}
                <ClauseFields value={clause} nth={i} options={options} start={start} last={draft.last} onChange={(value) => change(i, value)} />
              </div>
            ))}
            {clauses.length <= MAX_MORE && (
              <button
                type="button"
                data-testid="price-alert-more"
                className="mx-2 my-1 flex h-7 items-center gap-1 rounded-md bg-panel-hover px-2.5 text-[13px] hover:bg-edge-strong"
                onClick={() => setClauses((list) => [...list, textOf({ condition: 'above', price: start })])}
              >
                <Plus className="size-3.5" />
                Add a condition
              </button>
            )}
            <div className="mt-1 border-t border-panel-edge pt-1">
              <FieldRow label="Tell me">
                <select aria-label="Tell me" data-testid="price-alert-moment" className={cn(FIELD, 'w-60')} value={moment} onChange={(e) => setChosen(e.target.value as Moment)}>
                  <option value="now">As soon as it happens</option>
                  <option value="close">When the bar has closed</option>
                </select>
              </FieldRow>
              {onBars && timeframe !== null && (
                <FieldRow label="Bars">
                  <select aria-label="Bars" data-testid="price-alert-timeframe" className={cn(FIELD, 'w-60')} value={timeframe} onChange={(e) => setTimeframe(e.target.value)}>
                    {intervals.map((tf) => (
                      <option key={tf} value={tf}>
                        {tf}
                      </option>
                    ))}
                  </select>
                </FieldRow>
              )}
              <SwitchRow
                label="Every time"
                hint={once ? 'It stops after the first notice' : moves ? 'It measures the next move from the last notice' : 'It keeps watching after each notice'}
                on={!once}
                onChange={(every) => setOnce(!every)}
                testId="price-alert-every"
              />
              <FieldRow label="Keep watching">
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
            </div>
            {permission === 'default' && (
              <button type="button" className="mx-2 mt-1 h-7 rounded-md bg-panel-hover px-2.5 text-[13px] hover:bg-edge-strong" onClick={() => void Notification.requestPermission().then(setPermission)}>
                Also show it outside this tab
              </button>
            )}
            <p className="px-2 pt-2 text-[13px] text-ink-faint">
              {options.otherBars && (onBars || first.against !== null) ? "Alerts use the market's own candles, even where this chart draws other bars from them. " : ''}
              This page watches your alerts while it is open. A smart alert on the OMS works with the page closed.
            </p>
          </div>
          <div className="flex h-13 shrink-0 items-center justify-end gap-2 px-4">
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
