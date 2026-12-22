import type { IndicatorSpec, ParamSpec } from '@quantterminal/quant-wasm';
import { useState } from 'react';

import { Dialog, DialogContent } from '../ui/primitives.tsx';
import { ColorField, FIELD, FieldRow, LineField, NumberField } from '../ui/style.tsx';
import { cn } from '../ui/cn.ts';
import { changedParams, lookOf, optionLabel, paramValues, type IndicatorChange, type IndicatorInstance, type OutputStyle, type ParamValue } from './instance.ts';
import { PLOT_KINDS, PLOT_LABELS, type PlotKind } from './looks.ts';

const WORDS: Record<string, string> = {
  k_period: '%K length',
  d_period: '%D length',
  k_smoothing: '%K smoothing',
  ma_type: 'Average',
  v_factor: 'Volume factor',
  sigma: 'Sigma',
  source: 'Source',
};

/** `fast_period` → `Fast length`, as traders call it. */
export function paramLabel(name: string): string {
  const known = WORDS[name];
  if (known !== undefined) return known;
  const text = name
    .replace(/_?period(?=_|$)/, (m) => (m.startsWith('_') ? ' length' : 'length'))
    .replaceAll('_', ' ')
    .replace(/\b(atr|cci|ema|roc|rsi|sma|wma)\b/g, (m) => m.toUpperCase())
    .trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** `span_a` → `Span a`; a lone `value` is called what the indicator is. */
export function outputLabel(spec: Pick<IndicatorSpec, 'outputs' | 'name'>, output: string): string {
  if (output === 'value') return spec.outputs.length === 1 ? 'Line' : 'Main line';
  if (/^[kd]$/.test(output)) return `%${output.toUpperCase()}`;
  if (/^(macd|adx|cci|[rs]\d)$/.test(output)) return output.toUpperCase();
  if (output.endsWith('_di')) return output.startsWith('plus') ? '+DI' : '−DI';
  const text = output.replaceAll('_', ' ').replace(/ (\w)$/, (_, letter: string) => ` ${letter.toUpperCase()}`);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

interface IndicatorSettingsProps {
  spec: IndicatorSpec;
  instance: IndicatorInstance;
  onChange: (change: IndicatorChange) => void;
  onClose: () => void;
}

/** Inputs and look of an indicator. Changes show on the chart at once; Cancel puts back what was there. */
export function IndicatorSettings({ spec, instance, onChange, onClose }: IndicatorSettingsProps) {
  const [before] = useState(instance);
  const [tab, setTab] = useState<'inputs' | 'style'>(spec.params.length > 0 ? 'inputs' : 'style');
  const values = paramValues(spec, instance);
  const look = lookOf(spec, instance);
  const setParam = (name: string, value: ParamValue) => onChange({ params: changedParams(spec, { ...values, [name]: value }) });
  const restyle = (output: string, change: OutputStyle) => onChange({ styles: { ...instance.styles, [output]: { ...instance.styles[output], ...change } } });
  const changed = Object.keys(instance.params).length > 0 || Object.keys(instance.styles).length > 0;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent title={spec.name} dim={false} data-testid="indicator-settings" data-indicator={spec.id} className="w-[min(400px,calc(100vw-2rem))]">
        <div role="tablist" aria-label="Settings" className="mx-4 flex gap-1 rounded-lg bg-panel p-0.5">
          {(['inputs', 'style'] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              data-testid={`settings-tab-${id}`}
              aria-selected={tab === id}
              className="h-7 flex-1 rounded-md text-[14px] text-ink-muted hover:text-ink aria-selected:bg-edge-strong aria-selected:text-ink"
              onClick={() => setTab(id)}
            >
              {id === 'inputs' ? 'Inputs' : 'Style'}
            </button>
          ))}
        </div>
        <div className="min-h-28 flex-1 overflow-y-auto px-2 py-2">
          {tab === 'inputs' && spec.params.length === 0 && <p className="px-2 py-6 text-center text-[14px] text-ink-muted">This indicator has no inputs.</p>}
          {tab === 'inputs' && spec.params.map((p) => <ParamField key={p.name} param={p} value={values[p.name] ?? p.default} onChange={(v) => setParam(p.name, v)} />)}
          {tab === 'style' && spec.category === 'pattern' && (
            <p className="px-2 py-6 text-center text-[14px] text-ink-muted">Patterns are marked on their bars in the chart's up and down colors.</p>
          )}
          {tab === 'style' && spec.category !== 'pattern' && spec.outputs.length === 0 && (
            <p className="px-2 py-6 text-center text-[14px] text-ink-muted">Drawn in the chart's up and down colors.</p>
          )}
          {tab === 'style' &&
            spec.category !== 'pattern' &&
            Object.entries(look.plots).map(([output, plot]) => (
              <div key={output} data-testid="output-style" data-output={output} className="flex min-h-10 items-center gap-2 px-2 text-[14px]">
                <label className="flex min-w-0 flex-1 items-center gap-2.5">
                  <input type="checkbox" className="size-4 accent-ink" checked={!plot.hidden} onChange={(e) => restyle(output, { hidden: !e.target.checked })} />
                  <span className="truncate">{outputLabel(spec, output)}</span>
                </label>
                <ColorField label={`${outputLabel(spec, output)} color`} testId="output-color" value={plot.color} onChange={(color) => restyle(output, { color })} />
                {plot.mark === undefined && (
                  <>
                    <LineField
                      label={`${outputLabel(spec, output)} line`}
                      testId="output-line"
                      width={plot.width}
                      dash={plot.dash}
                      disabled={plot.kind === 'histogram' || plot.kind === 'dots'}
                      onChange={(c) => restyle(output, c)}
                    />
                    <select
                      aria-label={`${outputLabel(spec, output)} plot`}
                      data-testid="output-kind"
                      className={cn(FIELD, 'w-26')}
                      value={plot.kind}
                      onChange={(e) => restyle(output, { kind: e.target.value as PlotKind })}
                    >
                      {PLOT_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {PLOT_LABELS[k]}
                        </option>
                      ))}
                    </select>
                  </>
                )}
              </div>
            ))}
        </div>
        <div className="flex h-13 shrink-0 items-center gap-2 px-4">
          <button
            type="button"
            data-testid="settings-reset"
            disabled={!changed}
            className="h-8 rounded-md px-2.5 text-[14px] text-ink-muted hover:bg-panel-hover hover:text-ink disabled:opacity-40"
            onClick={() => onChange({ params: {}, styles: {} })}
          >
            Defaults
          </button>
          <div className="flex-1" />
          <button
            type="button"
            data-testid="settings-cancel"
            className="h-8 rounded-md bg-panel-hover px-3 text-[14px] hover:bg-edge-strong"
            onClick={() => {
              onChange({ params: before.params, styles: before.styles, hidden: before.hidden });
              onClose();
            }}
          >
            Cancel
          </button>
          <button type="button" data-testid="settings-done" className="h-8 rounded-md bg-ink px-3.5 text-[14px] font-medium text-canvas hover:bg-accent-strong" onClick={onClose}>
            Done
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ParamField({ param, value, onChange }: { param: ParamSpec; value: ParamValue; onChange: (value: ParamValue) => void }) {
  const label = paramLabel(param.name);
  if (param.type === 'choice') {
    return (
      <FieldRow label={label}>
        <select aria-label={label} data-testid={`param-${param.name}`} className={cn(FIELD, 'w-28')} value={String(value)} onChange={(e) => onChange(e.target.value)}>
          {param.options.map((o) => (
            <option key={o} value={o}>
              {optionLabel(o)}
            </option>
          ))}
        </select>
      </FieldRow>
    );
  }
  return (
    <FieldRow label={label}>
      <NumberField
        label={label}
        testId={`param-${param.name}`}
        value={Number(value)}
        min={param.min}
        max={param.max}
        step={param.type === 'int' ? 1 : param.default !== 0 && Math.abs(param.default) < 1 ? 0.01 : 0.1}
        onChange={(n) => onChange(param.type === 'int' ? Math.round(n) : n)}
      />
    </FieldRow>
  );
}
