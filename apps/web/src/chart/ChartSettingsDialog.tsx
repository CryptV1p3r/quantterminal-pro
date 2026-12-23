import { Play } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';

import { chime, fillChime } from '../alerts/chime.ts';
import { chooseFillSound, keepFillSound, ownFillSound, useOwnFillSound, type OwnSound } from '../alerts/fillSound.ts';
import { DEFAULT_NOTICES, notices, setNotices, useNotices, type NoticeSettings } from '../alerts/notices.ts';
import { cn } from '../ui/cn.ts';
import { PALETTE } from '../ui/palette.ts';
import { PHONE_CHIP, PHONE_CHIP_ROW } from '../ui/phone.ts';
import { Dialog, DialogContent } from '../ui/primitives.tsx';
import { ColorField, FIELD, FieldRow, LineField, NumberField, SelectRow, SwitchField, SwitchRow } from '../ui/style.tsx';
import type { TemplateBook } from '../workspace/templateBook.ts';
import { DATE_FORMATS, dateText } from './dateStyle.ts';
import { candlePaint } from './mainSeries.ts';
import { DEFAULT_CHART_SETTINGS, inksOf, SCALE_SIZES, type ChartSettings, type GridLines, type ProfitText } from './settings.ts';
import { roundStep, type SyntheticOptions } from './synthetic.ts';
import { TemplateMenu } from './TemplateMenu.tsx';
import { partsAt } from './timeFormat.ts';
import { CHART_TYPE_LABELS, isPriceDriven, type ChartType } from './types.ts';

const SECTIONS = [
  { id: 'bars', label: 'Bars' },
  { id: 'legend', label: 'Legend' },
  { id: 'scales', label: 'Scales and lines' },
  { id: 'time', label: 'Time scale' },
  { id: 'canvas', label: 'Canvas' },
  { id: 'trading', label: 'Trading' },
  { id: 'alerts', label: 'Alerts' },
] as const;
type SectionId = (typeof SECTIONS)[number]['id'];

type FlagKey = { [K in keyof ChartSettings]: ChartSettings[K] extends boolean ? K : never }[keyof ChartSettings];

const GRID_OPTIONS: readonly (readonly [GridLines, string])[] = [['both', 'Both'], ['vertical', 'Vertical'], ['horizontal', 'Horizontal'], ['none', 'None']];
const PROFIT_OPTIONS: readonly (readonly [ProfitText, string])[] = [['money', 'Money'], ['percent', 'Percent'], ['both', 'Money and percent'], ['none', 'Nothing']];

interface ChartSettingsDialogProps {
  settings: ChartSettings;
  templates: TemplateBook;
  onChange: (settings: ChartSettings) => void;
  /** The active chart's type and the brick, range or box size in use. */
  chartType: ChartType;
  synthetic: SyntheticOptions;
  /** The size the chart is drawn with: worked out from the bars while none is set, larger than the one set when that is too small. */
  drawnStep: number;
  onSynthetic: (change: Partial<SyntheticOptions>) => void;
  onClose: () => void;
}

/** How every chart in the workspace looks, and what it shows of orders and alerts. Changes show at once; Cancel puts back what was there. */
export function ChartSettingsDialog({ settings, templates, onChange, chartType, synthetic, drawnStep, onSynthetic, onClose }: ChartSettingsDialogProps) {
  const noticing = useNotices();
  const [before] = useState(() => ({ settings, synthetic, notices: notices() }));
  /** The fill sound from before this dialog changed it. */
  const soundBefore = useRef<{ sound: OwnSound | null } | null>(null);
  const noteSound = () => {
    soundBefore.current ??= { sound: ownFillSound() };
  };
  const [section, setSection] = useState<SectionId>('bars');
  const shown = { ...settings, ...inksOf(settings) };
  const set = (change: Partial<ChartSettings>) => onChange({ ...settings, ...change });
  const flag = (key: FlagKey, label: string, hint?: string) => <SwitchRow label={label} on={settings[key]} onChange={(on) => set({ [key]: on })} testId={`setting-${key}`} {...(hint === undefined ? {} : { hint })} />;
  const flagWith = (key: FlagKey, label: string, controls: ReactNode) => (
    <SwitchField label={label} on={settings[key]} onChange={(on) => set({ [key]: on })} testId={`setting-${key}`}>
      {controls}
    </SwitchField>
  );
  const color = (key: 'upColor' | 'downColor' | 'background' | 'gridColor' | 'crosshairColor' | 'scaleColor' | 'dayBreakColor' | 'bidColor' | 'askColor', label: string, more?: Pick<Parameters<typeof ColorField>[0], 'opacity'>) => (
    <ColorField label={label} testId={`setting-${key}`} value={shown[key]} onChange={(value) => set({ [key]: value })} {...more} />
  );
  /** A colour that follows the body's until one is chosen. */
  const follower = (key: 'borderUpColor' | 'borderDownColor' | 'wickUpColor' | 'wickDownColor', label: string, shown: string) => (
    <ColorField label={label} testId={`setting-${key}`} value={settings[key] ?? shown} onChange={(value) => set({ [key]: value })} auto={{ label: 'Follow the body', on: settings[key] === null, onPick: () => set({ [key]: null }) }} />
  );
  const [rising, falling] = [candlePaint({ ...settings, borders: true }, true), candlePaint({ ...settings, borders: true }, false)];
  const today = partsAt(Date.now(), 'UTC');
  const step = synthetic.step ?? drawnStep;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent title="Chart settings" dim={false} data-testid="chart-settings" className="h-[min(520px,76vh)] w-[min(640px,calc(100vw-2rem))] phone:h-[58dvh]">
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
                {flagWith('bodies', 'Body', <>{color('upColor', 'Rising color')}{color('downColor', 'Falling color')}</>)}
                {flagWith('borders', 'Borders', <>{follower('borderUpColor', 'Rising border', rising.borderColor)}{follower('borderDownColor', 'Falling border', falling.borderColor)}</>)}
                {flagWith('wicks', 'Wicks', <>{follower('wickUpColor', 'Rising wick', rising.wickColor)}{follower('wickDownColor', 'Falling wick', falling.wickColor)}</>)}
                <SwitchRow label="Color by the close before" hint="Otherwise by the bar's own open and close" testId="setting-colorBy" on={settings.colorBy === 'previous'} onChange={(on) => set({ colorBy: on ? 'previous' : 'open' })} />
                {flag('volume', 'Volume')}
                <FieldRow label="Decimals">
                  <select aria-label="Decimals" data-testid="setting-decimals" className={cn(FIELD, 'w-36')} value={settings.decimals ?? ''} onChange={(e) => set({ decimals: e.target.value === '' ? null : Number(e.target.value) })}>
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
                {flag('nameLabel', 'Name of the market', 'Beside the newest price')}
                {flag('percentLabel', 'Change over 24 hours', 'Beside the newest price')}
                {flag('countdown', "Time to the bar's close")}
                {flagWith('bidAsk', 'Bid and ask', <>{color('bidColor', 'Bid color')}{color('askColor', 'Ask color')}</>)}
                {flag('highLow', 'High and low on screen')}
                {flag('indicatorLabels', 'Newest indicator values')}
                {flag('plusButton', 'Plus button at the crosshair', 'Adds an alert, an order or a line at that price')}
                <FieldRow label="Text on both scales">
                  {color('scaleColor', 'Text color')}
                  <NumberField label="Text size" testId="setting-scaleSize" value={settings.scaleSize} min={SCALE_SIZES.least} max={SCALE_SIZES.most} step={1} className="w-20" onChange={(size) => set({ scaleSize: Math.round(size) })} />
                </FieldRow>
              </>
            )}
            {section === 'time' && (
              <>
                {flagWith('dayBreaks', 'Lines between days', <>{color('dayBreakColor', 'Color of the lines between days')}<LineField label="Style of the lines between days" testId="setting-dayBreakDash" dash={settings.dayBreakDash} onChange={({ dash }) => dash !== undefined && set({ dayBreakDash: dash })} /></>)}
                <SelectRow label="Date" testId="setting-dateFormat" value={settings.dateFormat} options={DATE_FORMATS.map((f) => [f, dateText(today, f)])} onChange={(dateFormat) => set({ dateFormat })} />
                {flag('weekday', 'Day of the week before the date')}
                <SelectRow label="Hours" testId="setting-hours12" value={settings.hours12 ? '12' : '24'} options={[['24', '24 hours'], ['12', 'AM and PM']]} onChange={(hours) => set({ hours12: hours === '12' })} />
                <FieldRow label="Space on the right, bars">
                  <NumberField label="Space on the right" testId="setting-marginRight" value={settings.marginRight} min={0} max={100} step={1} className="w-20" onChange={(marginRight) => set({ marginRight })} />
                </FieldRow>
              </>
            )}
            {section === 'canvas' && (
              <>
                <SelectRow
                  label="Background"
                  testId="setting-backgroundKind"
                  value={settings.backgroundTo === null ? 'plain' : 'gradient'}
                  options={[['plain', 'One color'], ['gradient', 'Gradient']]}
                  onChange={(kind) => set({ backgroundTo: kind === 'plain' ? null : PALETTE.raised })}
                >
                  {color('background', settings.backgroundTo === null ? 'Background color' : 'Color at the top')}
                  {settings.backgroundTo !== null && <ColorField label="Color at the bottom" testId="setting-backgroundTo" value={settings.backgroundTo} onChange={(backgroundTo) => set({ backgroundTo })} />}
                </SelectRow>
                <SelectRow label="Grid lines" testId="setting-grid" value={settings.grid} options={GRID_OPTIONS} onChange={(grid) => set({ grid })}>
                  {color('gridColor', 'Grid color', { opacity: { label: 'Opacity', value: settings.gridOpacity, max: 1, onChange: (gridOpacity) => set({ gridOpacity }) } })}
                  <LineField label="Style of the grid lines" testId="setting-gridDash" dash={settings.gridDash} onChange={({ dash }) => dash !== undefined && set({ gridDash: dash })} />
                </SelectRow>
                <FieldRow label="Crosshair">
                  {color('crosshairColor', 'Crosshair color')}
                  <LineField
                    label="Style of the crosshair"
                    testId="setting-crosshairLine"
                    width={settings.crosshairWidth}
                    dash={settings.crosshairDash}
                    onChange={({ width = settings.crosshairWidth, dash = settings.crosshairDash }) => set({ crosshairWidth: width, crosshairDash: dash })}
                  />
                </FieldRow>
                {flag('watermark', 'Symbol behind the bars')}
                <FieldRow label="Space above, %">
                  <NumberField label="Space above" value={settings.marginTop} min={0} max={40} step={1} className="w-20" onChange={(marginTop) => set({ marginTop })} />
                </FieldRow>
                <FieldRow label="Space below, %">
                  <NumberField label="Space below" value={settings.marginBottom} min={0} max={40} step={1} className="w-20" onChange={(marginBottom) => set({ marginBottom })} />
                </FieldRow>
              </>
            )}
            {section === 'trading' && (
              <>
                {flag('orders', 'Waiting orders', 'With their stop and targets')}
                {flag('positions', 'Open positions', 'With their stop and targets')}
                {flag('reverseButton', 'Button that turns a position around')}
                <SelectRow label="Profit on positions" testId="setting-positionProfit" value={settings.positionProfit} options={PROFIT_OPTIONS} onChange={(positionProfit) => set({ positionProfit })} />
                <SelectRow label="Profit at stops and targets" testId="setting-exitProfit" value={settings.exitProfit} options={PROFIT_OPTIONS} onChange={(exitProfit) => set({ exitProfit })} />
                {flag('fills', 'Arrows where orders filled')}
                {flag('fillLabels', 'Quantity and price beside the arrows')}
                <SwitchField label="Sound when an order fills" testId="setting-fillSound" on={noticing.fillSound} onChange={(fillSound) => setNotices({ fillSound })}>
                  <Volume label="Volume of the fill sound" testId="setting-fillVolume" field="fillVolume" value={noticing.fillVolume} play={fillChime} />
                </SwitchField>
                {noticing.fillSound && <OwnSoundRow volume={noticing.fillVolume} onBefore={noteSound} />}
              </>
            )}
            {section === 'alerts' && (
              <>
                {flag('alertLines', 'Lines of alerts')}
                <SwitchRow label="Messages stay until you close them" hint="Otherwise they go after six seconds" testId="setting-keepAlerts" on={noticing.keepAlerts} onChange={(keepAlerts) => setNotices({ keepAlerts })} />
                <FieldRow label="Volume of the alert sound">
                  <Volume label="Volume of the alert sound" testId="setting-alertVolume" field="alertVolume" value={noticing.alertVolume} play={chime} />
                </FieldRow>
              </>
            )}
          </div>
        </div>
        <div className="flex h-13 shrink-0 items-center gap-2 px-4 phone:h-16">
          <TemplateMenu
            book={templates}
            settings={settings}
            onChange={onChange}
            onReset={() => {
              onChange(DEFAULT_CHART_SETTINGS);
              setNotices(DEFAULT_NOTICES);
              noteSound();
              void keepFillSound(null);
            }}
          />
          <div className="flex-1" />
          <button
            type="button"
            data-testid="settings-cancel"
            className="h-8 rounded-md bg-panel-hover px-3 text-[14px] hover:bg-edge-strong"
            onClick={() => {
              onChange(before.settings);
              setNotices(before.notices);
              if (soundBefore.current !== null) void keepFillSound(soundBefore.current.sound);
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

/** How loud a sound is, heard once the slider is let go and with the button beside it. */
function Volume({ label, testId, field, value, play }: { label: string; testId: string; field: 'alertVolume' | 'fillVolume'; value: number; play: (volume: number) => void }) {
  const change = (volume: number) => setNotices({ [field]: volume } satisfies Partial<NoticeSettings>);
  return (
    <span className="flex shrink-0 items-center gap-2">
      <input
        type="range"
        aria-label={label}
        data-testid={testId}
        min={0}
        max={1}
        step={0.05}
        value={value}
        className="w-28 accent-ink"
        onChange={(e) => change(Number(e.target.value))}
        onPointerUp={(e) => play(Number(e.currentTarget.value))}
      />
      <span className="tnum w-9 text-right text-[13px] text-ink-muted">{Math.round(value * 100)}%</span>
      <button type="button" aria-label={`Play, ${label.toLowerCase()}`} title="Play" className="grid size-7 place-items-center rounded-md text-ink-muted hover:bg-panel-hover hover:text-ink phone:size-9" onClick={() => play(value)}>
        <Play className="size-3.5" />
      </button>
    </span>
  );
}

/** Which sound a fill makes: the built-in one, or a file of the user's that stays in this browser. `onBefore` is called ahead of a change. */
function OwnSoundRow({ volume, onBefore }: { volume: number; onBefore: () => void }) {
  const own = useOwnFillSound();
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const button = 'h-8 shrink-0 rounded-md bg-panel-hover px-3 text-[13px] hover:bg-edge-strong';
  const choose = async (file: File) => {
    onBefore();
    try {
      await chooseFillSound(file);
      setProblem(null);
      fillChime(volume);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    }
  };
  const backToBuiltIn = () => {
    onBefore();
    setProblem(null);
    void keepFillSound(null);
  };
  return (
    <>
      <div className="flex min-h-9 items-center gap-3 px-2 text-[14px] phone:py-0.5">
        <span className="min-w-0 flex-1">
          Fill sound
          <span data-testid="fill-sound-name" title={own?.name} className="block truncate text-[13px] text-ink-faint">
            {own?.name ?? 'Built-in'}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-2">
          {own !== null && (
            <button type="button" data-testid="fill-sound-builtin" className={button} onClick={backToBuiltIn}>
              Use built-in
            </button>
          )}
          <button type="button" className={button} onClick={() => input.current?.click()}>
            Choose file
          </button>
          <input
            ref={input}
            type="file"
            accept="audio/*"
            aria-label="Sound file for filled orders"
            data-testid="fill-sound-file"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              // The same file can be chosen again.
              e.target.value = '';
              if (file !== undefined) void choose(file);
            }}
          />
        </span>
      </div>
      {problem !== null && (
        <p role="alert" data-testid="fill-sound-problem" className="px-2 text-right text-[13px] text-down">
          {problem}
        </p>
      )}
    </>
  );
}
