import { useState } from 'react';

import { cn } from '../ui/cn.ts';
import { PHONE_CHIP, PHONE_CHIP_ROW } from '../ui/phone.ts';
import { Dialog, DialogContent } from '../ui/primitives.tsx';
import { ColorField, FIELD, FieldRow, NumberField, SwitchRow } from '../ui/style.tsx';
import { DEFAULT_CHART_SETTINGS, GRID_LINES, type ChartSettings, type GridLines } from './settings.ts';
import { roundStep, type SyntheticOptions } from './synthetic.ts';
import { CHART_TYPE_LABELS, isPriceDriven, type ChartType } from './types.ts';

const SECTIONS = [
  { id: 'bars', label: 'Bars' },
  { id: 'legend', label: 'Legend' },
  { id: 'scales', label: 'Scales and lines' },
  { id: 'canvas', label: 'Canvas' },
] as const;
type SectionId = (typeof SECTIONS)[number]['id'];

const GRID_LABELS: Record<GridLines, string> = { both: 'Both', vertical: 'Vertical', horizontal: 'Horizontal', none: 'None' };

interface ChartSettingsDialogProps {
  settings: ChartSettings;
  onChange: (settings: ChartSettings) => void;
  /** The active chart's type and the brick, range or box size in use. */
  chartType: ChartType;
  synthetic: SyntheticOptions;
  /** The size the chart is drawn with: worked out from the bars while none is set, larger than the one set when that is too small. */
  drawnStep: number;
  onSynthetic: (change: Partial<SyntheticOptions>) => void;
  onClose: () => void;
}

/** Colours, legend, scales and canvas of every chart in the workspace. Changes show at once; Cancel puts back what was there. */
export function ChartSettingsDialog({ settings, onChange, chartType, synthetic, drawnStep, onSynthetic, onClose }: ChartSettingsDialogProps) {
  const [before] = useState({ settings, synthetic });
  const [section, setSection] = useState<SectionId>('bars');
  const set = (change: Partial<ChartSettings>) => onChange({ ...settings, ...change });
  const flag = (key: { [K in keyof ChartSettings]: ChartSettings[K] extends boolean ? K : never }[keyof ChartSettings], label: string, hint?: string) => (
    <SwitchRow label={label} on={settings[key]} onChange={(on) => set({ [key]: on })} testId={`setting-${key}`} {...(hint === undefined ? {} : { hint })} />
  );
  const step = synthetic.step ?? drawnStep;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent title="Chart settings" dim={false} data-testid="chart-settings" className="h-[min(520px,76vh)] w-[min(600px,calc(100vw-2rem))] phone:h-[58dvh]">
        <div className="flex min-h-0 flex-1 phone:flex-col">
          <nav aria-label="Settings" className={cn('flex w-40 shrink-0 flex-col gap-0.5 px-2', PHONE_CHIP_ROW)}>
            {SECTIONS.map((s) => (
              <button
                key={s.id}
                type="button"
                data-testid={`settings-section-${s.id}`}
                aria-pressed={section === s.id}
                className={cn('h-8 rounded-md px-2.5 text-left text-[14px] text-ink-muted hover:bg-panel-hover hover:text-ink aria-pressed:bg-edge-strong aria-pressed:text-ink', PHONE_CHIP)}
                onClick={() => setSection(s.id)}
              >
                {s.label}
              </button>
            ))}
          </nav>
          <div className="min-w-0 flex-1 overflow-y-auto pr-3 pb-2 phone:px-3">
            {section === 'bars' && (
              <>
                <FieldRow label="Rising and falling">
                  <ColorField label="Rising color" testId="setting-upColor" value={settings.upColor} onChange={(upColor) => set({ upColor })} />
                  <ColorField label="Falling color" testId="setting-downColor" value={settings.downColor} onChange={(downColor) => set({ downColor })} />
                </FieldRow>
                {flag('wicks', 'Candle wicks')}
                {flag('borders', 'Candle borders')}
                {flag('volume', 'Volume')}
                <FieldRow label="Decimals">
                  <select aria-label="Decimals" data-testid="setting-decimals" className={cn(FIELD, 'w-28 phone:w-36')} value={settings.decimals ?? ''} onChange={(e) => set({ decimals: e.target.value === '' ? null : Number(e.target.value) })}>
                    <option value="">Automatic</option>
                    {[0, 1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                </FieldRow>
                {isPriceDriven(chartType) && (
                  <>
                    {chartType !== 'line_break' && (
                      <FieldRow label={`${CHART_TYPE_LABELS[chartType]} size`} hint={synthetic.step === null ? 'Chosen from the typical bar' : drawnStep > synthetic.step ? `Too small to draw, shown with ${drawnStep}` : 'In price'}>
                        {synthetic.step !== null && (
                          <button type="button" className="h-7 rounded-md px-2 text-[13px] text-ink-muted hover:bg-panel-hover hover:text-ink" onClick={() => onSynthetic({ step: null })}>
                            Automatic
                          </button>
                        )}
                        <NumberField label="Size" testId="setting-step" value={step} min={1e-9} max={1e12} step={roundStep(step / 10)} onChange={(v) => onSynthetic({ step: v })} />
                      </FieldRow>
                    )}
                    {chartType === 'line_break' && (
                      <FieldRow label="Lines to break">
                        <NumberField label="Lines to break" testId="setting-lines" value={synthetic.lines} min={1} max={50} step={1} onChange={(v) => onSynthetic({ lines: Math.round(v) })} />
                      </FieldRow>
                    )}
                    {chartType === 'point_figure' && (
                      <FieldRow label="Boxes to reverse">
                        <NumberField label="Boxes to reverse" testId="setting-reversal" value={synthetic.reversal} min={1} max={50} step={1} onChange={(v) => onSynthetic({ reversal: Math.round(v) })} />
                      </FieldRow>
                    )}
                  </>
                )}
              </>
            )}
            {section === 'legend' && (
              <>
                {flag('legendTitle', 'Symbol and interval')}
                {flag('legendValues', 'Open, high, low and close')}
                {flag('legendChange', 'Change from the bar before')}
                {flag('legendVolume', 'Volume')}
                {flag('indicatorInputs', 'Indicator inputs')}
                {flag('indicatorValues', 'Indicator values')}
              </>
            )}
            {section === 'scales' && (
              <>
                {flag('priceLine', 'Line at the newest price')}
                {flag('countdown', "Time to the bar's close")}
                {flag('highLow', 'High and low on screen')}
                {flag('indicatorLabels', 'Newest indicator values')}
                {flag('plusButton', 'Plus button at the crosshair', 'Adds an alert, an order or a line at that price')}
              </>
            )}
            {section === 'canvas' && (
              <>
                <FieldRow label="Background">
                  <ColorField label="Background color" testId="setting-background" value={settings.background} onChange={(background) => set({ background })} />
                </FieldRow>
                <FieldRow label="Grid lines">
                  <select aria-label="Grid lines" data-testid="setting-grid" className={cn(FIELD, 'w-28 phone:w-36')} value={settings.grid} onChange={(e) => set({ grid: e.target.value as GridLines })}>
                    {GRID_LINES.map((g) => (
                      <option key={g} value={g}>
                        {GRID_LABELS[g]}
                      </option>
                    ))}
                  </select>
                </FieldRow>
                {flag('watermark', 'Symbol behind the bars')}
                <FieldRow label="Space above, %">
                  <NumberField label="Space above" value={settings.marginTop} min={0} max={40} step={1} onChange={(marginTop) => set({ marginTop })} />
                </FieldRow>
                <FieldRow label="Space below, %">
                  <NumberField label="Space below" value={settings.marginBottom} min={0} max={40} step={1} onChange={(marginBottom) => set({ marginBottom })} />
                </FieldRow>
                <FieldRow label="Space on the right, bars">
                  <NumberField label="Space on the right" testId="setting-marginRight" value={settings.marginRight} min={0} max={100} step={1} onChange={(marginRight) => set({ marginRight })} />
                </FieldRow>
              </>
            )}
          </div>
        </div>
        <div className="flex h-13 shrink-0 items-center gap-2 px-4 phone:h-16">
          <button type="button" data-testid="settings-reset" className="h-8 rounded-md px-2.5 text-[14px] text-ink-muted hover:bg-panel-hover hover:text-ink" onClick={() => onChange(DEFAULT_CHART_SETTINGS)}>
            Defaults
          </button>
          <div className="flex-1" />
          <button
            type="button"
            data-testid="settings-cancel"
            className="h-8 rounded-md bg-panel-hover px-3 text-[14px] hover:bg-edge-strong"
            onClick={() => {
              onChange(before.settings);
              if (JSON.stringify(before.synthetic) !== JSON.stringify(synthetic)) onSynthetic(before.synthetic);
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
