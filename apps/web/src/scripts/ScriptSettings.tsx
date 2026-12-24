import type { ScriptInfo, ScriptInput, ScriptValue } from '@quantterminal/quant-wasm';
import { Info } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';

import type { AlertMoment, ChartIndicator, IndicatorChange, IndicatorInstance, OutputStyle, ParamValue } from '../indicators/instance.ts';
import { PLOT_KINDS, PLOT_LABELS, type PlotKind } from '../indicators/looks.ts';
import { NothingToSet, SettingsFrame } from '../indicators/SettingsFrame.tsx';
import { localInput, zonedTime } from '../shell/zonedTime.ts';
import { cn } from '../ui/cn.ts';
import { ColorField, FIELD, LineField, NumberField } from '../ui/style.tsx';
import { Tip } from '../ui/primitives.tsx';
import { ALERT_CALLS, callsAlert } from './alerts.ts';
import { changedInputs, checkScript, inputValues, type UserScript } from './model.ts';
import { DRAWING_SWITCHES, type DrawingSwitch } from './scene.ts';

const TABS = [
  { id: 'inputs', label: 'Inputs' },
  { id: 'style', label: 'Style' },
  { id: 'alerts', label: 'Alerts' },
] as const;
type Tab = (typeof TABS)[number]['id'];

interface ScriptSettingsProps {
  script: UserScript;
  instance: IndicatorInstance;
  /** What it shows on its chart. */
  indicator: ChartIndicator | undefined;
  timeZone: string;
  onChange: (change: IndicatorChange) => void;
  onClose: () => void;
}

/** What a script asks for, how its plots look, and which of its alerts are on. Changes show on the chart at once. */
export function ScriptSettings({ script, instance, indicator, timeZone, onChange, onClose }: ScriptSettingsProps) {
  const info = useMemo(() => checkScript(script.source), [script.source]);
  const [before] = useState(instance);
  const [tab, setTab] = useState<Tab>(info.inputs.length > 0 ? 'inputs' : 'style');
  const alerts = instance.alerts ?? {};
  const changed = [instance.params, instance.styles, alerts].some((x) => Object.keys(x).length > 0);
  const cancel = () => {
    onChange({ params: before.params, styles: before.styles, hidden: before.hidden, alerts: before.alerts ?? {} });
    onClose();
  };
  return (
    <SettingsFrame title={info.title || script.name} indicator={instance.id} tabs={TABS} tab={tab} onTab={setTab} changed={changed} onReset={() => onChange({ params: {}, styles: {}, alerts: {} })} onCancel={cancel} onClose={onClose}>
      {tab === 'inputs' && <Inputs info={info} instance={instance} active={indicator?.script?.result?.run.active} timeZone={timeZone} onChange={(params) => onChange({ params })} />}
      {tab === 'style' && <Style instance={instance} indicator={indicator} onChange={(styles) => onChange({ styles })} />}
      {tab === 'alerts' && <Alerts source={script.source} titles={info.alerts} alerts={alerts} onChange={(next) => onChange({ alerts: next })} />}
    </SettingsFrame>
  );
}

/** The inputs under their headings, those that share a line together. */
export function inputRows(inputs: readonly ScriptInput[]): { group: string; rows: ScriptInput[][] }[] {
  const groups = new Map<string, ScriptInput[][]>();
  const lines = new Map<string, ScriptInput[]>();
  for (const input of inputs) {
    const group = input.group ?? '';
    const rows = groups.get(group) ?? [];
    groups.set(group, rows);
    const line = input.inline === undefined || input.inline === '' ? undefined : lines.get(`${group}\n${input.inline}`);
    if (line !== undefined) {
      line.push(input);
      continue;
    }
    const row = [input];
    rows.push(row);
    if (input.inline) lines.set(`${group}\n${input.inline}`, row);
  }
  return [...groups].map(([group, rows]) => ({ group, rows }));
}

interface InputsProps {
  info: ScriptInfo;
  instance: IndicatorInstance;
  /** Which inputs mean something with the others as they are. */
  active: readonly boolean[] | undefined;
  timeZone: string;
  onChange: (params: Record<string, ParamValue>) => void;
}

function Inputs({ info, instance, active, timeZone, onChange }: InputsProps) {
  const values = inputValues(info, instance.params);
  if (info.inputs.length === 0) return <NothingToSet>This script has no inputs.</NothingToSet>;
  const off = new Set(info.inputs.filter((_, i) => active?.[i] === false).map((i) => i.id));
  return inputRows(info.inputs).map(({ group, rows }) => (
    <section key={group} aria-label={group || undefined} className="pb-2">
      {group !== '' && <h3 className="px-2 pt-2 pb-1 text-[13px] text-ink-faint">{group}</h3>}
      {rows.map((row) => (
        <div key={row[0]?.id} className={cn('flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 px-2 py-0.5 text-[14px]', row.length === 1 && 'flex-nowrap')}>
          {row.map((input) => (
            <InputField
              key={input.id}
              input={input}
              alone={row.length === 1}
              off={off.has(input.id)}
              value={values[input.id] ?? input.default}
              timeZone={timeZone}
              onChange={(value) => onChange(changedInputs(info, { ...values, [input.id]: value }))}
            />
          ))}
        </div>
      ))}
    </section>
  ));
}

interface InputFieldProps {
  input: ScriptInput;
  /** Nothing else is on its line. */
  alone: boolean;
  off: boolean;
  value: ScriptValue;
  timeZone: string;
  onChange: (value: ScriptValue) => void;
}

function InputField({ input, alone, off, value, timeZone, onChange }: InputFieldProps) {
  const label = input.title;
  const hint = input.tooltip === undefined || input.tooltip === '' ? null : (
    <Tip label={<span className="block max-w-72 whitespace-pre-wrap">{input.tooltip}</span>}>
      <button type="button" aria-label={`About ${label}`} className="grid size-5 shrink-0 place-items-center rounded text-ink-faint hover:text-ink">
        <Info className="size-3.5" strokeWidth={1.75} />
      </button>
    </Tip>
  );
  const box = { 'data-testid': 'script-input', 'data-input': input.id, 'data-off': off, className: cn('flex min-w-0 items-center gap-2', alone && 'flex-1', off && 'pointer-events-none opacity-40') };
  if (input.kind === 'bool') {
    return (
      <div {...box}>
        <label className="flex min-w-0 items-center gap-2.5">
          <input type="checkbox" aria-label={label} disabled={off} className="size-4 shrink-0 accent-ink" checked={value === true} onChange={(e) => onChange(e.target.checked)} />
          <span className="min-w-0">{label}</span>
        </label>
        {hint}
      </div>
    );
  }
  if (input.kind === 'text_area') {
    return (
      <div {...box} className={cn(box.className, 'flex-col items-stretch gap-1 py-1')}>
        <span className="flex items-center gap-2">
          {label}
          {hint}
        </span>
        <TextField input={input} value={value} area onChange={onChange} />
      </div>
    );
  }
  return (
    <div {...box}>
      {label !== '' && <span className={cn('min-w-0', alone && 'flex-1')}>{label}{alone && hint !== null && <span className="ml-1.5 inline-flex align-[-4px]">{hint}</span>}</span>}
      <Control input={input} value={value} timeZone={timeZone} onChange={onChange} />
      {!alone && hint}
    </div>
  );
}

/** Prices a script can be asked to read. */
const SOURCES: readonly [string, string][] = [
  ['open', 'Open'],
  ['high', 'High'],
  ['low', 'Low'],
  ['close', 'Close'],
  ['hl2', '(H + L) / 2'],
  ['hlc3', '(H + L + C) / 3'],
  ['ohlc4', '(O + H + L + C) / 4'],
  ['hlcc4', '(H + L + C + C) / 4'],
];
const TIMEFRAMES: readonly [string, string][] = [
  ['', "The chart's"],
  ['1', '1 minute'],
  ['3', '3 minutes'],
  ['5', '5 minutes'],
  ['15', '15 minutes'],
  ['30', '30 minutes'],
  ['60', '1 hour'],
  ['120', '2 hours'],
  ['240', '4 hours'],
  ['D', '1 day'],
  ['W', '1 week'],
  ['M', '1 month'],
];

function Control({ input, value, timeZone, onChange }: Pick<InputFieldProps, 'input' | 'value' | 'timeZone' | 'onChange'>) {
  const label = input.title || input.id;
  const choice = (options: readonly (readonly [string, string])[], picked: string, onPick: (value: string) => void) => (
    <select aria-label={label} className={cn(FIELD, 'max-w-44 min-w-0')} value={picked} onChange={(e) => onPick(e.target.value)}>
      {options.map(([v, text]) => (
        <option key={v} value={v}>
          {text}
        </option>
      ))}
    </select>
  );
  if (input.options !== undefined && input.options.length > 0) {
    const { options } = input;
    return choice(options.map((o, i) => [String(i), o.label] as const), String(Math.max(0, options.findIndex((o) => o.value === value))), (i) => onChange(options[Number(i)]?.value ?? input.default));
  }
  switch (input.kind) {
    case 'int':
    case 'float':
    case 'price':
      return (
        <NumberField
          label={label}
          value={Number(value ?? 0)}
          min={input.min ?? Number.NEGATIVE_INFINITY}
          max={input.max ?? Number.POSITIVE_INFINITY}
          step={input.step ?? (input.kind === 'int' ? 1 : 0.1)}
          className="w-24"
          onChange={(n) => onChange(input.kind === 'int' ? Math.round(n) : n)}
        />
      );
    case 'color': {
      const hex = typeof value === 'string' && /^#[0-9a-f]{6}/i.test(value) ? value : '#000000FF';
      const alpha = hex.length === 9 ? Number.parseInt(hex.slice(7), 16) / 255 : 1;
      const write = (rgb: string, a: number) => onChange(`${rgb.toUpperCase()}${Math.round(a * 255).toString(16).padStart(2, '0').toUpperCase()}`);
      return <ColorField label={label} testId="script-color" value={hex.slice(0, 7).toLowerCase()} onChange={(rgb) => write(rgb, alpha)} opacity={{ value: alpha, max: 1, onChange: (a) => write(hex.slice(0, 7), a) }} />;
    }
    case 'source':
      return choice(SOURCES, String(value), onChange);
    case 'timeframe': {
      const text = String(value ?? '');
      return choice(TIMEFRAMES.some(([v]) => v === text) ? TIMEFRAMES : [...TIMEFRAMES, [text, text]], text, onChange);
    }
    case 'session':
      return <SessionField input={input} value={String(value ?? '')} onChange={onChange} />;
    case 'time':
      return (
        <input
          type="datetime-local"
          aria-label={label}
          className={cn(FIELD, 'tnum')}
          value={typeof value === 'number' ? localInput(value, timeZone) : ''}
          onChange={(e) => {
            const time = zonedTime(e.target.value, timeZone);
            if (time !== null) onChange(time);
          }}
        />
      );
    default:
      return <TextField input={input} value={value} onChange={onChange} />;
  }
}

/** A text that takes effect when it is done: every letter would run the script again. */
function TextField({ input, value, area = false, onChange }: { input: ScriptInput; value: ScriptValue; area?: boolean; onChange: (value: string) => void }) {
  const [text, setText] = useState<string | null>(null);
  const done = () => {
    if (text !== null && text !== value) onChange(text);
    setText(null);
  };
  const same = { 'aria-label': input.title || input.id, value: text ?? String(value ?? ''), maxLength: 4096, onBlur: done };
  return area ? (
    <textarea {...same} rows={3} className={cn(FIELD, 'h-auto w-full resize-y py-1.5')} onChange={(e) => setText(e.target.value)} />
  ) : (
    <input type="text" {...same} className={cn(FIELD, 'w-36 min-w-0')} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && done()} />
  );
}

const SESSION = /^(\d\d)(\d\d)-(\d\d)(\d\d)(:[1-7]+)?$/;

/** `0930-1600:23456` as two times of day; anything more involved is written out. */
function SessionField({ input, value, onChange }: { input: ScriptInput; value: string; onChange: (value: string) => void }) {
  const m = SESSION.exec(value);
  // `2400` ends a day; a field for times knows it as midnight.
  const [from, to] = m === null ? ['', ''] : [`${m[1]}:${m[2]}`, m[3] === '24' ? '00:00' : `${m[3]}:${m[4]}`];
  if (m === null) return <TextField input={input} value={value} onChange={onChange} />;
  const write = (a: string, b: string) => a !== '' && b !== '' && onChange(`${a.replace(':', '')}-${b.replace(':', '')}${m[5] ?? ''}`);
  const label = input.title || input.id;
  return (
    <span className="flex items-center gap-1.5">
      <input type="time" aria-label={`${label}, from`} className={cn(FIELD, 'tnum')} value={from} onChange={(e) => write(e.target.value, to)} />
      <span className="text-ink-faint">to</span>
      <input type="time" aria-label={`${label}, to`} className={cn(FIELD, 'tnum')} value={to} onChange={(e) => write(from, e.target.value)} />
    </span>
  );
}

const SWITCH_LABELS: Record<DrawingSwitch, string> = { lines: 'Lines', labels: 'Labels', boxes: 'Boxes', tables: 'Table' };

function Style({ instance, indicator, onChange }: { instance: IndicatorInstance; indicator: ChartIndicator | undefined; onChange: (styles: Record<string, OutputStyle>) => void }) {
  const { styles } = instance;
  const scene = indicator?.script?.scene ?? null;
  const drawings = indicator?.script?.result?.run.drawings;
  if (scene === null || drawings === undefined) return <NothingToSet>Its plots and drawings appear here after it has run on the chart.</NothingToSet>;
  const restyle = (name: string, change: OutputStyle) => onChange({ ...styles, [name]: { ...styles[name], ...change } });
  const drawn: Record<DrawingSwitch, number> = { lines: drawings.lines.length + drawings.polylines.length + drawings.linefills.length, labels: drawings.labels.length, boxes: drawings.boxes.length, tables: drawings.tables.length };
  const switches = (Object.keys(DRAWING_SWITCHES) as DrawingSwitch[]).filter((s) => drawn[s] > 0 || styles[DRAWING_SWITCHES[s]]?.hidden === true);
  if (scene.plots.length === 0 && switches.length === 0) return <NothingToSet>This script draws nothing on this chart.</NothingToSet>;
  const row = (name: string, label: string, hidden: boolean, controls: ReactNode) => (
    <div key={name} data-testid="output-style" data-output={name} className="flex min-h-10 items-center gap-2 px-2 text-[14px]">
      <label className="flex min-w-0 flex-1 items-center gap-2.5">
        <input type="checkbox" className="size-4 accent-ink" checked={!hidden} onChange={(e) => restyle(name, { hidden: !e.target.checked })} />
        <span className="truncate">{label}</span>
      </label>
      {controls}
    </div>
  );
  return (
    <>
      {scene.plots.map((plot) => {
        const { name, kind } = plot;
        const look = indicator?.look.plots[name];
        if (look === undefined) return null;
        return row(
          name,
          name,
          plot.hidden,
          <>
            <ColorField label={`${name} color`} testId="output-color" value={look.color} onChange={(color) => restyle(name, { color })} />
            {(kind === 'line' || kind === 'level') && (
              <LineField label={`${name} line`} testId="output-line" width={look.width} dash={look.dash} disabled={look.kind === 'histogram' || look.kind === 'dots'} onChange={(c) => restyle(name, c)} />
            )}
            {kind === 'line' && (
              <select aria-label={`${name} plot`} data-testid="output-kind" className={cn(FIELD, 'w-26')} value={look.kind} onChange={(e) => restyle(name, { kind: e.target.value as PlotKind })}>
                {PLOT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {PLOT_LABELS[k]}
                  </option>
                ))}
              </select>
            )}
          </>,
        );
      })}
      {switches.map((s) => row(DRAWING_SWITCHES[s], SWITCH_LABELS[s], styles[DRAWING_SWITCHES[s]]?.hidden === true, null))}
    </>
  );
}

const MOMENTS: readonly { id: AlertMoment | 'off'; label: string }[] = [
  { id: 'off', label: 'Off' },
  { id: 'close', label: 'When the bar closes' },
  { id: 'now', label: 'As soon as it is true' },
];

function Alerts({ source, titles, alerts, onChange }: { source: string; titles: readonly string[]; alerts: Record<string, AlertMoment>; onChange: (alerts: Record<string, AlertMoment>) => void }) {
  const [permission, setPermission] = useState(() => (typeof Notification === 'undefined' ? 'unsupported' : Notification.permission));
  const rows = [...new Set(titles)].map((title) => ({ key: title, label: title }));
  if (callsAlert(source)) rows.push({ key: ALERT_CALLS, label: 'Alerts it sends itself' });
  if (rows.length === 0) return <NothingToSet>This script has no alerts. Add one with alertcondition() or alert().</NothingToSet>;
  const set = (key: string, moment: string) => {
    const { [key]: _, ...rest } = alerts;
    onChange(moment === 'off' ? rest : { ...rest, [key]: moment as AlertMoment });
  };
  return (
    <>
      {rows.map(({ key, label }) => (
        <div key={key} className="flex min-h-10 items-center gap-3 px-2 py-1 text-[14px] leading-snug">
          <span className="min-w-0 flex-1 break-words">{label}</span>
          <select aria-label={label} data-testid="script-alert" data-alert={key} className={FIELD} value={alerts[key] ?? 'off'} onChange={(e) => set(key, e.target.value)}>
            {MOMENTS.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </div>
      ))}
      <p className="px-2 pt-2 text-[13px] leading-relaxed text-ink-faint">They run while this chart is on screen in an open page. You get a notice and a sound.</p>
      {permission === 'default' && (
        <button type="button" className="mx-2 mt-2 h-7 rounded-md bg-panel-hover px-2.5 text-[13px] hover:bg-edge-strong" onClick={() => void Notification.requestPermission().then(setPermission)}>
          Also show browser notifications
        </button>
      )}
    </>
  );
}
