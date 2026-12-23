import {
  AlarmClockPlus,
  ArrowDown,
  ArrowUp,
  Bell,
  BellOff,
  Braces,
  CalendarSearch,
  Camera,
  ClipboardPaste,
  Check,
  Copy,
  Eye,
  EyeOff,
  Files,
  ListTree,
  Lock,
  LockOpen,
  MoveHorizontal,
  Palette,
  PencilLine,
  RotateCcw,
  Save,
  Settings2,
  SkipForward,
  Trash2,
} from 'lucide-react';

import { linesOfDrawing } from '../drawings/levels.ts';
import { DRAWING_LABELS, NEEDS_TEXT, type Drawing } from '../drawings/model.ts';
import { entryTypeAt, type Side } from '../trade/orders.ts';
import { cn } from '../ui/cn.ts';
import { MenuCheckboxItem, MenuItem, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuShortcut, MenuSub, MenuSubContent, MenuSubTrigger, PointerMenu } from '../ui/primitives.tsx';
import { templateOf, type ChartTemplate } from '../workspace/templateBook.ts';
import type { PaneMenu } from './handle.ts';
import type { ChartSettings } from './settings.ts';
import { SCALE_LABELS, SCALE_MODES, type PriceScale, type ScaleMode } from './types.ts';

/** What a chart's menus can do. */
export type ChartCommand =
  | { type: 'reset-view' | 'newest' | 'go-to' | 'snapshot' | 'chart-settings' | 'save-template' | 'default-look' | 'objects' | 'paste' | 'remove-drawings' | 'remove-indicators' }
  | { type: 'copy-price' | 'alert' | 'line' | 'buy' | 'sell'; price: number }
  | { type: 'auto-scale'; on: boolean }
  | { type: 'scale'; change: Partial<PriceScale> }
  | { type: 'settings'; change: Partial<ChartSettings> }
  | { type: 'template'; id: string }
  | { type: 'drawing'; id: string; do: 'settings' | 'text' | 'clone' | 'copy' | 'lock' | 'hide' | 'alert' | 'delete' }
  | { type: 'indicator'; key: string; do: 'settings' | 'source' | 'alert' | 'hide' | 'duplicate' | 'up' | 'down' | 'remove' }
  | { type: 'price-alert'; id: string; do: 'edit' | 'pause' | 'remove' };

interface ChartMenuProps {
  menu: PaneMenu | null;
  onClose: () => void;
  onCommand: (command: ChartCommand) => void;
  formatPrice: (price: number) => string;
  symbol: string;
  /** The market's newest price: an order on one side of it waits as a limit, on the other as a stop. */
  last: number | null;
  scale: PriceScale;
  /** Compared instruments hold the scale in percent. */
  comparing: boolean;
  autoScale: boolean;
  settings: ChartSettings;
  templates: readonly ChartTemplate[];
  /** The drawing under the pointer. */
  drawing: Drawing | null;
  /** Whether the user may change it (a viewer of a chart room may not). */
  editable: boolean;
  indicator: { name: string; hidden: boolean; first: boolean; last: boolean; /** The user's own, with code to show. */ script: boolean } | null;
  /** The price alert under the pointer. */
  alert: string | null;
  drawings: number;
  indicators: number;
  canPaste: boolean;
}

/** The right-click menus of a chart: its background, its price and time scales, a drawing or an indicator. */
export function ChartMenu(p: ChartMenuProps) {
  const { menu, onCommand: run } = p;
  const price = menu !== null && (menu.kind === 'chart' || menu.kind === 'price') ? menu.price : null;
  return (
    <PointerMenu at={menu} onClose={p.onClose} data-testid="chart-menu" data-kind={menu?.kind} className="min-w-60">
      {menu?.kind === 'price' && price !== null && <AtPrice price={price} text={p.formatPrice(price)} symbol={p.symbol} last={p.last} run={run} />}
      {menu?.kind === 'chart' && (
        <>
          <MenuItem data-testid="menu-reset-view" onSelect={() => run({ type: 'reset-view' })}>
            <RotateCcw />
            Reset chart view
            <MenuShortcut>Alt+R</MenuShortcut>
          </MenuItem>
          {price !== null && (
            <>
              <MenuSeparator />
              <MenuItem data-testid="menu-copy-price" onSelect={() => run({ type: 'copy-price', price })}>
                <Copy />
                Copy price {p.formatPrice(price)}
              </MenuItem>
              <AtPrice price={price} text={p.formatPrice(price)} symbol={p.symbol} last={p.last} run={run} />
            </>
          )}
          <MenuSeparator />
          <MenuItem data-testid="menu-paste" disabled={!p.canPaste} onSelect={() => run({ type: 'paste' })}>
            <ClipboardPaste />
            Paste drawing
            <MenuShortcut>Ctrl+V</MenuShortcut>
          </MenuItem>
          <MenuItem data-testid="menu-objects" onSelect={() => run({ type: 'objects' })}>
            <ListTree />
            Objects and data
          </MenuItem>
          <MenuItem data-testid="menu-snapshot" onSelect={() => run({ type: 'snapshot' })}>
            <Camera />
            Save chart image
            <MenuShortcut>Ctrl+Alt+S</MenuShortcut>
          </MenuItem>
          <MenuSeparator />
          <MenuItem data-testid="menu-remove-drawings" disabled={p.drawings === 0} onSelect={() => run({ type: 'remove-drawings' })}>
            <Trash2 />
            Remove {p.drawings} drawing{p.drawings === 1 ? '' : 's'}
          </MenuItem>
          <MenuItem data-testid="menu-remove-indicators" disabled={p.indicators === 0} onSelect={() => run({ type: 'remove-indicators' })}>
            <Trash2 />
            Remove {p.indicators} indicator{p.indicators === 1 ? '' : 's'}
          </MenuItem>
          <MenuSeparator />
          <Templates p={p} />
          <SettingsItem run={run} />
        </>
      )}
      {menu?.kind === 'scale' && (
        <>
          <MenuCheckboxItem data-testid="menu-auto-scale" checked={p.autoScale} onCheckedChange={(on) => run({ type: 'auto-scale', on: on === true })}>
            Fit the bars on screen
          </MenuCheckboxItem>
          <MenuCheckboxItem data-testid="menu-invert" checked={p.scale.inverted} onCheckedChange={(on) => run({ type: 'scale', change: { inverted: on === true } })}>
            Invert scale
          </MenuCheckboxItem>
          <MenuSeparator />
          <MenuRadioGroup value={p.comparing && p.scale.mode !== 'indexed' ? 'percent' : p.scale.mode} onValueChange={(mode) => run({ type: 'scale', change: { mode: mode as ScaleMode } })}>
            {SCALE_MODES.map((mode) => (
              <MenuRadioItem key={mode} value={mode} data-testid={`menu-scale-${mode}`} disabled={p.comparing && (mode === 'normal' || mode === 'log')}>
                {SCALE_LABELS[mode]}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
          <MenuSeparator />
          <MenuLabel>Labels and lines</MenuLabel>
          <Setting p={p} name="priceLine" label="Line at the newest price" />
          <Setting p={p} name="nameLabel" label="Name of the market" />
          <Setting p={p} name="percentLabel" label="Change over the day" />
          <Setting p={p} name="bidAsk" label="Bid and ask" />
          <Setting p={p} name="countdown" label="Time to the bar's close" />
          <Setting p={p} name="highLow" label="High and low on screen" />
          <Setting p={p} name="indicatorLabels" label="Newest indicator values" />
          <Setting p={p} name="plusButton" label="Plus button" />
          <MenuSeparator />
          <SettingsItem run={run} />
        </>
      )}
      {menu?.kind === 'time' && (
        <>
          <MenuItem data-testid="menu-go-to" onSelect={() => run({ type: 'go-to' })}>
            <CalendarSearch />
            Go to a date
            <MenuShortcut>Alt+G</MenuShortcut>
          </MenuItem>
          <MenuItem data-testid="menu-newest" onSelect={() => run({ type: 'newest' })}>
            <SkipForward />
            Newest bar
            <MenuShortcut>Alt+Shift+→</MenuShortcut>
          </MenuItem>
          <MenuItem data-testid="menu-reset-view" onSelect={() => run({ type: 'reset-view' })}>
            <RotateCcw />
            Reset chart view
            <MenuShortcut>Alt+R</MenuShortcut>
          </MenuItem>
          <MenuSeparator />
          <Setting p={p} name="dayBreaks" label="Lines between days" />
          <MenuSeparator />
          <SettingsItem run={run} />
        </>
      )}
      {menu?.kind === 'drawing' && p.drawing !== null && <DrawingItems drawing={p.drawing} editable={p.editable} run={run} />}
      {menu?.kind === 'alert' && p.alert !== null && (
        <>
          <MenuLabel>{p.alert}</MenuLabel>
          <MenuItem data-testid="menu-alert-edit" onSelect={() => run({ type: 'price-alert', id: menu.id, do: 'edit' })}>
            <PencilLine />
            Edit alert
          </MenuItem>
          <MenuItem data-testid="menu-alert-pause" onSelect={() => run({ type: 'price-alert', id: menu.id, do: 'pause' })}>
            <BellOff />
            Pause
          </MenuItem>
          <MenuSeparator />
          <MenuItem data-testid="menu-alert-remove" onSelect={() => run({ type: 'price-alert', id: menu.id, do: 'remove' })}>
            <Trash2 />
            Remove
          </MenuItem>
        </>
      )}
      {menu?.kind === 'indicator' && p.indicator !== null && <IndicatorItems id={menu.key} indicator={p.indicator} run={run} />}
    </PointerMenu>
  );
}

type Run = (command: ChartCommand) => void;

/** The saved looks, one click away. */
function Templates({ p: { templates, settings, onCommand: run } }: { p: ChartMenuProps }) {
  const current = templateOf(templates, settings);
  return (
    <MenuSub>
      <MenuSubTrigger data-testid="menu-templates">
        <Palette />
        Chart template
      </MenuSubTrigger>
      <MenuSubContent className="max-h-80 max-w-64 min-w-52 overflow-y-auto">
        {templates.map((t) => (
          <MenuItem key={t.id} data-testid="menu-template" data-name={t.name} onSelect={() => run({ type: 'template', id: t.id })}>
            <Check className={cn(current?.id !== t.id && 'invisible')} />
            <span className="truncate">{t.name}</span>
          </MenuItem>
        ))}
        {templates.length > 0 && <MenuSeparator />}
        <MenuItem data-testid="menu-template-save" onSelect={() => run({ type: 'save-template' })}>
          <Save />
          Save as a template
        </MenuItem>
        <MenuItem data-testid="menu-template-default" onSelect={() => run({ type: 'default-look' })}>
          <RotateCcw />
          Default look
        </MenuItem>
      </MenuSubContent>
    </MenuSub>
  );
}

function SettingsItem({ run }: { run: Run }) {
  return (
    <MenuItem data-testid="menu-chart-settings" onSelect={() => run({ type: 'chart-settings' })}>
      <Settings2 />
      Chart settings
    </MenuItem>
  );
}

function AtPrice({ price, text, symbol, last, run }: { price: number; text: string; symbol: string; last: number | null; run: Run }) {
  const kind = (side: Side) => (entryTypeAt(side, price, last) === 'LIMIT' ? 'limit' : 'stop');
  return (
    <>
      <MenuItem data-testid="menu-alert" onSelect={() => run({ type: 'alert', price })}>
        <AlarmClockPlus />
        Alert me at {text}
        <MenuShortcut>Alt+A</MenuShortcut>
      </MenuItem>
      <MenuItem data-testid="menu-buy" onSelect={() => run({ type: 'buy', price })}>
        <ArrowUp className="text-up!" />
        Buy {symbol} at {text} {kind('BUY')}
      </MenuItem>
      <MenuItem data-testid="menu-sell" onSelect={() => run({ type: 'sell', price })}>
        <ArrowDown className="text-down!" />
        Sell {symbol} at {text} {kind('SELL')}
      </MenuItem>
      <MenuItem data-testid="menu-line" onSelect={() => run({ type: 'line', price })}>
        <MoveHorizontal />
        Draw a line at {text}
        <MenuShortcut>Alt+H</MenuShortcut>
      </MenuItem>
    </>
  );
}

function Setting({ p, name, label }: { p: ChartMenuProps; name: 'priceLine' | 'nameLabel' | 'percentLabel' | 'bidAsk' | 'countdown' | 'highLow' | 'indicatorLabels' | 'plusButton' | 'dayBreaks'; label: string }) {
  return (
    <MenuCheckboxItem data-testid={`menu-setting-${name}`} checked={p.settings[name]} onSelect={(e) => e.preventDefault()} onCheckedChange={(on) => p.onCommand({ type: 'settings', change: { [name]: on === true } })}>
      {label}
    </MenuCheckboxItem>
  );
}

function DrawingItems({ drawing, editable, run }: { drawing: Drawing; editable: boolean; run: Run }) {
  const act = (what: Extract<ChartCommand, { type: 'drawing' }>['do']) => () => run({ type: 'drawing', id: drawing.id, do: what });
  const locked = drawing.locked === true;
  const lines = linesOfDrawing(drawing).length;
  return (
    <>
      <MenuLabel>{DRAWING_LABELS[drawing.kind]}</MenuLabel>
      <MenuItem data-testid="menu-drawing-settings" disabled={!editable} onSelect={act('settings')}>
        <Settings2 />
        Settings
      </MenuItem>
      {NEEDS_TEXT.includes(drawing.kind) && (
        <MenuItem data-testid="menu-drawing-text" disabled={!editable || locked} onSelect={act('text')}>
          <PencilLine />
          Edit text
        </MenuItem>
      )}
      {lines > 0 && (
        <MenuItem data-testid="menu-drawing-alert" onSelect={act('alert')}>
          <Bell />
          {lines === 1 ? 'Alert me at this line' : 'Alert me at one of its lines'}
        </MenuItem>
      )}
      <MenuSeparator />
      <MenuItem data-testid="menu-drawing-clone" onSelect={act('clone')}>
        <Files />
        Clone
      </MenuItem>
      <MenuItem data-testid="menu-drawing-copy" onSelect={act('copy')}>
        <Copy />
        Copy
        <MenuShortcut>Ctrl+C</MenuShortcut>
      </MenuItem>
      <MenuSeparator />
      <MenuItem data-testid="menu-drawing-lock" disabled={!editable} onSelect={act('lock')}>
        {locked ? <LockOpen /> : <Lock />}
        {locked ? 'Unlock' : 'Lock'}
      </MenuItem>
      <MenuItem data-testid="menu-drawing-hide" disabled={!editable} onSelect={act('hide')}>
        <EyeOff />
        Hide
      </MenuItem>
      <MenuItem data-testid="menu-drawing-delete" disabled={!editable} onSelect={act('delete')}>
        <Trash2 />
        Remove
        <MenuShortcut>Del</MenuShortcut>
      </MenuItem>
    </>
  );
}

function IndicatorItems({ id, indicator, run }: { id: string; indicator: NonNullable<ChartMenuProps['indicator']>; run: Run }) {
  const act = (what: Extract<ChartCommand, { type: 'indicator' }>['do']) => () => run({ type: 'indicator', key: id, do: what });
  return (
    <>
      <MenuLabel>{indicator.name}</MenuLabel>
      <MenuItem data-testid="menu-indicator-settings" onSelect={act('settings')}>
        <Settings2 />
        Settings
      </MenuItem>
      {indicator.script && (
        <MenuItem data-testid="menu-indicator-source" onSelect={act('source')}>
          <Braces />
          Source code
        </MenuItem>
      )}
      <MenuItem data-testid="menu-indicator-alert" onSelect={act('alert')}>
        <Bell />
        Alert me on this indicator
      </MenuItem>
      <MenuItem data-testid="menu-indicator-hide" onSelect={act('hide')}>
        {indicator.hidden ? <Eye /> : <EyeOff />}
        {indicator.hidden ? 'Show' : 'Hide'}
      </MenuItem>
      <MenuItem data-testid="menu-indicator-duplicate" onSelect={act('duplicate')}>
        <Files />
        Duplicate
      </MenuItem>
      <MenuSeparator />
      <MenuItem data-testid="menu-indicator-up" disabled={indicator.first} onSelect={act('up')}>
        <ArrowUp />
        Move up
      </MenuItem>
      <MenuItem data-testid="menu-indicator-down" disabled={indicator.last} onSelect={act('down')}>
        <ArrowDown />
        Move down
      </MenuItem>
      <MenuSeparator />
      <MenuItem data-testid="menu-indicator-remove" onSelect={act('remove')}>
        <Trash2 />
        Remove
      </MenuItem>
    </>
  );
}
