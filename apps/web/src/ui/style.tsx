/** Pickers for colours, line widths and line styles, shared by the drawing, indicator and chart settings. */

import { Check } from 'lucide-react';
import { useId, useState } from 'react';

import { cn } from './cn.ts';
import { SWATCHES } from './palette.ts';
import { Popover, PopoverContent, PopoverTrigger } from './primitives.tsx';

export type LineWidth = 1 | 2 | 3 | 4;
export type LineDash = 'solid' | 'dashed' | 'dotted';

const HEX = /^#?[0-9a-f]{6}$/i;
const WIDTHS: readonly LineWidth[] = [1, 2, 3, 4];
const DASHES: readonly LineDash[] = ['solid', 'dashed', 'dotted'];
export const DASH_LABELS: Record<LineDash, string> = { solid: 'Solid', dashed: 'Dashed', dotted: 'Dotted' };
const DASH_ARRAY: Record<LineDash, string | undefined> = { solid: undefined, dashed: '5 3', dotted: '1 3' };

/** A short sample of a line. */
export function LineSample({ width, dash, className }: { width: LineWidth; dash: LineDash; className?: string }) {
  return (
    <svg viewBox="0 0 24 12" className={cn('h-3 w-6', className)} aria-hidden="true">
      <path d="M1 6h22" stroke="currentColor" strokeWidth={width} strokeDasharray={DASH_ARRAY[dash]} strokeLinecap={dash === 'dotted' ? 'round' : 'butt'} fill="none" />
    </svg>
  );
}

const TRIGGER = 'grid h-7 shrink-0 place-items-center rounded-md hover:bg-panel-hover data-[state=open]:bg-panel-hover';

interface ColorFieldProps {
  label: string;
  value: string;
  onChange: (color: string) => void;
  /** Opacity of the area, 0 to 1, when there is one to set. */
  opacity?: { value: number; max: number; onChange: (value: number) => void; label?: string } | undefined;
  /** What the colour follows as long as none is chosen. */
  auto?: { label: string; on: boolean; onPick: () => void } | undefined;
  disabled?: boolean;
  testId?: string;
}

/** A colour as a square that opens the swatches, a hex field and, for filled things, the opacity. */
export function ColorField({ label, value, onChange, opacity, auto, disabled = false, testId }: ColorFieldProps) {
  const [text, setText] = useState<string | null>(null);
  const commit = (raw: string) => {
    if (HEX.test(raw)) onChange((raw.startsWith('#') ? raw : `#${raw}`).toLowerCase());
    setText(null);
  };
  return (
    <Popover onOpenChange={() => setText(null)}>
      <PopoverTrigger asChild>
        <button type="button" data-testid={testId} data-color={value} aria-label={label} title={label} disabled={disabled} className={cn(TRIGGER, 'w-7 disabled:opacity-40')}>
          <span className="size-4 rounded-[5px] shadow-[inset_0_0_0_1px_rgba(255,255,255,0.18)]" style={{ background: value }} />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-[212px] p-2.5" onPointerDown={(e) => e.stopPropagation()}>
        <div className="grid grid-cols-6 gap-1.5">
          {SWATCHES.map((c) => (
            <button
              key={c}
              type="button"
              data-testid="swatch"
              data-color={c}
              aria-label={c}
              aria-pressed={c === value.toLowerCase()}
              className="size-7 rounded-md shadow-[inset_0_0_0_1px_rgba(255,255,255,0.12)] outline-offset-2 hover:outline-2 hover:outline-edge-strong aria-pressed:outline-2 aria-pressed:outline-ink"
              style={{ background: c }}
              onClick={() => onChange(c)}
            />
          ))}
        </div>
        {auto !== undefined && (
          <button type="button" data-testid="color-auto" aria-pressed={auto.on} className="mt-2 flex h-7 w-full items-center justify-between rounded-md bg-panel-hover px-2 text-[13px] text-ink-muted hover:text-ink aria-pressed:text-ink" onClick={auto.onPick}>
            {auto.label}
            {auto.on && <Check className="size-3.5" />}
          </button>
        )}
        <label className="mt-2.5 flex items-center gap-2 text-[13px] text-ink-muted">
          Hex
          <input
            aria-label={`${label}, hex`}
            data-testid="color-hex"
            className="h-7 min-w-0 flex-1 rounded-md bg-panel-hover px-2 font-mono text-[13px] text-ink outline-none focus:bg-edge-strong"
            value={text ?? value}
            maxLength={7}
            onChange={(e) => setText(e.target.value)}
            onBlur={(e) => commit(e.target.value.trim())}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commit(e.currentTarget.value.trim());
            }}
          />
        </label>
        {opacity !== undefined && (
          <label className="mt-2 flex items-center gap-2 text-[13px] text-ink-muted">
            {opacity.label ?? 'Fill'}
            <input
              type="range"
              aria-label={`${label}, ${opacity.label === undefined ? 'fill opacity' : 'opacity'}`}
              min={0}
              max={opacity.max}
              step={0.02}
              value={opacity.value}
              className="min-w-0 flex-1 accent-ink"
              onChange={(e) => opacity.onChange(Number(e.target.value))}
            />
            <span className="tnum w-8 text-right text-ink">{Math.round(opacity.value * 100)}%</span>
          </label>
        )}
      </PopoverContent>
    </Popover>
  );
}

interface LineFieldProps {
  label: string;
  /** Left out where only the style can be chosen. */
  width?: LineWidth;
  dash: LineDash;
  onChange: (change: { width?: LineWidth; dash?: LineDash }) => void;
  disabled?: boolean;
  testId?: string;
}

/** Width and style of a line behind one button that shows the line. */
export function LineField({ label, width, dash, onChange, disabled = false, testId }: LineFieldProps) {
  const option = 'grid h-8 w-full place-items-center rounded-md text-ink hover:bg-panel-hover aria-pressed:bg-edge-strong';
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" data-testid={testId} data-width={width} data-dash={dash} aria-label={label} title={label} disabled={disabled} className={cn(TRIGGER, 'w-9 text-ink disabled:opacity-40')}>
          <LineSample width={width ?? 1} dash={dash} />
        </button>
      </PopoverTrigger>
      <PopoverContent className={cn('grid gap-x-2 gap-y-1 p-2', width === undefined ? 'w-[96px]' : 'w-[176px] grid-cols-2')} onPointerDown={(e) => e.stopPropagation()}>
        {width !== undefined && (
          <div className="grid content-start gap-1">
            {WIDTHS.map((w) => (
              <button key={w} type="button" data-testid={`line-width-${w}`} aria-label={`${w} px`} aria-pressed={w === width} className={option} onClick={() => onChange({ width: w })}>
                <LineSample width={w} dash="solid" />
              </button>
            ))}
          </div>
        )}
        <div className="grid content-start gap-1">
          {DASHES.map((d) => (
            <button key={d} type="button" data-testid={`line-dash-${d}`} aria-label={DASH_LABELS[d]} aria-pressed={d === dash} className={option} onClick={() => onChange({ dash: d })}>
              <LineSample width={2} dash={d} />
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** A switch with its label on the left, for settings lists. */
export function SwitchRow({ label, on, onChange, testId, hint }: { label: string; on: boolean; onChange: (on: boolean) => void; testId?: string; hint?: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} data-testid={testId} className="group flex min-h-9 w-full items-center gap-3 rounded-md px-2 py-1 text-left text-[14px] hover:bg-panel-hover" onClick={() => onChange(!on)}>
      <span className="min-w-0 flex-1">
        {label}
        {hint !== undefined && <span className="block text-[13px] text-ink-faint">{hint}</span>}
      </span>
      <Knob />
    </button>
  );
}

const Knob = () => (
  <span className="relative h-4.5 w-8 shrink-0 rounded-full bg-edge-strong transition-colors group-aria-checked:bg-ink" aria-hidden="true">
    <span className="absolute top-0.5 left-0.5 size-3.5 rounded-full bg-ink-muted transition-transform group-aria-checked:translate-x-3.5 group-aria-checked:bg-canvas" />
  </span>
);

/** A switch with the colours or lines of what it shows beside it. */
export function SwitchField({ label, on, onChange, testId, hint, children }: { label: string; on: boolean; onChange: (on: boolean) => void; testId?: string; hint?: string; children: React.ReactNode }) {
  const id = useId();
  return (
    <div className="flex min-h-9 items-center gap-1.5 rounded-md px-2 text-[14px] hover:bg-panel-hover phone:py-0.5">
      <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer py-1.5">
        {label}
        {hint !== undefined && <span className="block text-[13px] text-ink-faint">{hint}</span>}
      </label>
      {children}
      <button id={id} type="button" role="switch" aria-checked={on} data-testid={testId} className="group grid h-7 shrink-0 place-items-center pl-1.5" onClick={() => onChange(!on)}>
        <Knob />
      </button>
    </div>
  );
}

/** A row with a choice from a short list. */
export function SelectRow<T extends string>({ label, value, options, onChange, testId, hint, children }: { label: string; value: T; options: readonly (readonly [T, string])[]; onChange: (value: T) => void; testId?: string; hint?: string; children?: React.ReactNode }) {
  return (
    <FieldRow label={label} {...(hint === undefined ? {} : { hint })}>
      {children}
      <select aria-label={label} data-testid={testId} className={cn(FIELD, 'min-w-36')} value={value} onChange={(e) => onChange(e.target.value as T)}>
        {options.map(([id, text]) => (
          <option key={id} value={id}>
            {text}
          </option>
        ))}
      </select>
    </FieldRow>
  );
}

/** A labelled row whose control sits on the right. */
export function FieldRow({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <div className="flex min-h-9 items-center gap-3 px-2 text-[14px] phone:py-0.5">
      <span className="min-w-0 flex-1">
        {label}
        {hint !== undefined && <span className="block text-[13px] text-ink-faint">{hint}</span>}
      </span>
      {children}
    </div>
  );
}

export const FIELD = 'h-8 rounded-md bg-panel-hover px-2 text-[14px] text-ink outline-none focus-visible:bg-edge-strong';

interface NumberFieldProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  testId?: string;
  className?: string;
}

/** A number that takes effect once it is one, and goes back to the last good value otherwise. */
export function NumberField({ label, value, min, max, step, onChange, testId, className }: NumberFieldProps) {
  const [text, setText] = useState<string | null>(null);
  const take = (raw: string): boolean => {
    const n = raw.trim() === '' ? Number.NaN : Number(raw);
    if (!Number.isFinite(n) || n < min || n > max) return false;
    if (n !== value) onChange(n);
    return true;
  };
  return (
    <input
      type="number"
      inputMode="decimal"
      aria-label={label}
      data-testid={testId}
      className={cn(FIELD, 'tnum w-28', className)}
      min={min}
      max={max}
      step={step}
      value={text ?? value}
      onChange={(e) => {
        setText(e.target.value);
        take(e.target.value);
      }}
      onBlur={() => setText(null)}
    />
  );
}
