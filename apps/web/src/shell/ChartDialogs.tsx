/** The windows a chart opens: settings of an indicator, a drawing or the charts, a date to go to, an interval, a layout's name, a price alert, the shortcuts. */

import type { IndicatorSpec } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';
import { useEffect } from 'react';

import type { AlertOptions } from '../alerts/options.ts';
import { PriceAlertDialog, type AlertDraft } from '../alerts/PriceAlertDialog.tsx';
import type { NewAlert } from '../alerts/usePriceAlerts.ts';
import { ChartSettingsDialog } from '../chart/ChartSettingsDialog.tsx';
import type { ChartSettings } from '../chart/settings.ts';
import type { SyntheticOptions } from '../chart/synthetic.ts';
import { DrawingSettings } from '../drawings/DrawingSettings.tsx';
import type { Drawing } from '../drawings/model.ts';
import type { PaneIndicators } from '../indicators/compute.ts';
import type { IndicatorChange } from '../indicators/instance.ts';
import { IndicatorSettings } from '../indicators/IndicatorSettings.tsx';
import { ScriptSettings } from '../scripts/ScriptSettings.tsx';
import { scriptIdOf } from '../scripts/ids.ts';
import type { UserScript } from '../scripts/model.ts';
import type { PaneState } from '../workspace/state.ts';
import type { TemplateBook } from '../workspace/templateBook.ts';
import { NameDialog } from './LayoutMenu.tsx';
import { GoToDialog, IntervalDialog, ShortcutsDialog } from './QuickDialogs.tsx';

export type ChartDialog =
  | { kind: 'indicator'; pane: number; key: string }
  | { kind: 'drawing'; id: string }
  | { kind: 'chart' | 'goto' | 'shortcuts' | 'layout-name' | 'new-layout' | 'template-name' }
  | { kind: 'interval'; text: string }
  | { kind: 'price-alert'; draft: AlertDraft };

interface ChartDialogsProps {
  dialog: ChartDialog | null;
  /** A page lies in front of the charts. */
  covered: boolean;
  onClose: () => void;
  catalog: readonly IndicatorSpec[];
  scripts: ReadonlyMap<string, UserScript>;
  /** What the indicators of each pane show. */
  indicators: readonly PaneIndicators[];
  panes: readonly PaneState[];
  active: PaneState | undefined;
  /** Bars the active chart shows, and the size its bricks or boxes take by default. */
  bars: readonly NormalizedBar[];
  drawnStep: number;
  drawings: readonly Drawing[];
  timeZone: string;
  settings: ChartSettings;
  layoutNames: readonly string[];
  templates: TemplateBook;
  onIndicator: (pane: number, key: string, change: IndicatorChange) => void;
  onDrawing: (drawing: Drawing) => void;
  onSettings: (settings: ChartSettings) => void;
  onSynthetic: (paneId: string, change: Partial<SyntheticOptions>) => void;
  onGo: (time: number) => void;
  intervalAvailable: (tf: string) => boolean;
  onInterval: (tf: string) => void;
  onLayoutName: (name: string) => void;
  onNewLayout: (name: string) => void;
  /** What an alert on a market can compare. */
  alertOptions: (instrument: string) => AlertOptions;
  onAlert: (id: string | null, alert: NewAlert) => void;
}

export function ChartDialogs(p: ChartDialogsProps) {
  const { dialog, onClose } = p;
  // Settings stay open beside the chart, so what they are about can go while they are: removed there, or behind a page.
  const gone =
    (dialog?.kind === 'indicator' && (p.covered || p.panes[dialog.pane]?.indicators.every((x) => x.key !== dialog.key) !== false)) ||
    (dialog?.kind === 'drawing' && (p.covered || p.drawings.every((d) => d.id !== dialog.id))) ||
    (dialog?.kind === 'chart' && p.covered);
  useEffect(() => {
    if (gone) onClose();
  });
  if (gone) return null;
  switch (dialog?.kind) {
    case undefined:
      return null;
    case 'indicator': {
      const instance = p.panes[dialog.pane]?.indicators.find((x) => x.key === dialog.key);
      if (instance === undefined) return null;
      const onChange = (change: IndicatorChange) => p.onIndicator(dialog.pane, instance.key, change);
      const script = p.scripts.get(scriptIdOf(instance.id) ?? '');
      if (script !== undefined) {
        const shown = p.indicators[dialog.pane]?.indicators.find((x) => x.key === instance.key);
        return <ScriptSettings key={instance.key} script={script} instance={instance} indicator={shown} timeZone={p.timeZone} onChange={onChange} onClose={onClose} />;
      }
      const spec = p.catalog.find((s) => s.id === instance.id);
      return spec === undefined ? null : <IndicatorSettings key={instance.key} spec={spec} instance={instance} onChange={onChange} onClose={onClose} />;
    }
    case 'drawing': {
      const drawing = p.drawings.find((d) => d.id === dialog.id);
      return drawing === undefined ? null : <DrawingSettings key={drawing.id} drawing={drawing} timeZone={p.timeZone} onChange={p.onDrawing} onClose={onClose} />;
    }
    case 'chart':
      return p.active === undefined ? null : (
        <ChartSettingsDialog settings={p.settings} templates={p.templates} onChange={p.onSettings} paneId={p.active.id} chartType={p.active.chartType} synthetic={p.active.synthetic} drawnStep={p.drawnStep} onSynthetic={p.onSynthetic} onClose={onClose} />
      );
    case 'goto': {
      const [first, last] = [p.bars[0], p.bars.at(-1)];
      return first === undefined || last === undefined ? null : <GoToDialog timeZone={p.timeZone} from={first.ts_open} to={last.ts_open} onGo={p.onGo} onClose={onClose} />;
    }
    case 'interval':
      return <IntervalDialog initial={dialog.text} available={p.intervalAvailable} onPick={p.onInterval} onClose={onClose} />;
    case 'layout-name':
      return <NameDialog title="Save layout" action="Save" initial="" taken={p.layoutNames} replaces onName={p.onLayoutName} onClose={onClose} />;
    case 'new-layout':
      return <NameDialog title="New layout" action="Create" initial="" taken={p.layoutNames} onName={p.onNewLayout} onClose={onClose} />;
    case 'template-name':
      return <NameDialog what="template" title="Save template" action="Save" initial="" taken={p.templates.templates.map((t) => t.name)} replaces onName={(name) => p.templates.save(name, p.settings)} onClose={onClose} />;
    case 'price-alert':
      return <PriceAlertDialog draft={dialog.draft} options={p.alertOptions(dialog.draft.instrument)} timeZone={p.timeZone} onSave={(alert) => p.onAlert(dialog.draft.id, alert)} onClose={onClose} />;
    case 'shortcuts':
      return <ShortcutsDialog onClose={onClose} />;
  }
}
