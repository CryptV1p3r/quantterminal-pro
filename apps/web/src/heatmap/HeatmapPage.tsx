import type { BarSeriesSummary, MarketStore, UniverseSummary } from '@quantterminal/sdk';
import { Camera, ChevronDown, ChevronLeft, CircleDot, Copy, Download, Expand, Hexagon, Info, Minus, Palette, Plus, RefreshCw, Search, Shapes, Shrink, X, type LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

import { downloadFile } from '../data/download.ts';
import { toneOf } from '../shell/quotes.ts';
import { cn } from '../ui/cn.ts';
import { Menu, MenuContent, MenuItem, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger, Popover, PopoverContent, PopoverTrigger, Tip } from '../ui/primitives.tsx';
import { SwitchRow } from '../ui/style.tsx';
import { MarketImport } from '../market/MarketImport.tsx';
import { squarify } from './treemap.ts';
import { HeatmapMap, type MapHandle } from './HeatmapMap.tsx';
import { HeatmapTable } from './HeatmapTable.tsx';
import { breadth, COLOR_LABELS, fitView, GROUP_LABELS, KIND_LABELS, SIZE_LABELS, stepsOf, tickerOf, UNIVERSES, universeOf, type MapKind, type MapView, type Tile, type UniverseId } from './model.ts';
import { formatFigure } from './paint.ts';
import { HEAT, INTENSITIES, scaled, stepLabel, type Steps } from './scale.ts';
import { loadHeatmapSettings, saveHeatmapSettings, viewOf, type HeatmapSettings } from './settings.ts';
import { composeHeatmap } from './snapshot.ts';
import { TileMark } from './TileMark.tsx';
import { useMapData } from './useMapData.ts';

interface HeatmapPageProps {
  /** On screen, so it may fetch. */
  active: boolean;
  store: MarketStore | null;
  summaries: ReadonlyMap<string, BarSeriesSummary>;
  /** The watchlist's instruments. */
  watched: readonly string[];
  version: number;
  onWritten: () => void;
  /** Shows an instrument on the chart. */
  onOpen: (instrument: string) => void;
  notice: (text: string) => void;
}

const KINDS: readonly MapKind[] = ['stocks', 'crypto', 'etfs', 'exchange', 'mine'];
const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** What the size of a tile means, in the words of its kind of market. */
function sizeLabel(view: MapView, id: MapView['size']): string {
  const { kind } = universeOf(view.universe);
  if (id !== 'cap') return SIZE_LABELS[id];
  return kind === 'stocks' ? 'Index weight' : kind === 'etfs' ? 'Tokenized assets' : SIZE_LABELS.cap;
}

/** The heatmaps: stocks by sector, coins, ETFs by asset class, an exchange's markets and the user's own symbols. */
export function HeatmapPage({ active, store, summaries, watched, version, onWritten, onOpen, notice }: HeatmapPageProps) {
  const [settings, setSettings] = useState<HeatmapSettings>(loadHeatmapSettings);
  useEffect(() => saveHeatmapSettings(settings), [settings]);
  const change = useCallback((part: Partial<HeatmapSettings>) => setSettings((s) => ({ ...s, ...part })), []);
  const view = useMemo(() => fitView(viewOf(settings)), [settings.universe, settings.views]);
  const universe = universeOf(view.universe);
  const setView = (part: Partial<MapView>) => setSettings((s) => ({ ...s, views: { ...s.views, [view.universe]: fitView({ ...view, ...part }) } }));

  const [stored, setStored] = useState<readonly UniverseSummary[]>([]);
  useEffect(() => {
    if (store === null) return undefined;
    let live = true;
    store.universes().then(
      (u) => live && setStored(u),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [store, version]);

  const map = useMapData(view, settings.filters, { active, summaries, watched, store, version });
  const tiles = useMemo(() => map.data?.tiles ?? [], [map.data]);
  const [drill, setDrill] = useState<string | null>(null);
  const [step, setStep] = useState<number | null>(null);
  const [zoomed, setZoomed] = useState(false);
  const [full, setFull] = useState(false);
  const handle = useRef<MapHandle>(null);
  useEffect(() => {
    setDrill(null);
    setStep(null);
  }, [view.universe, view.group]);

  // One group opened by its header, or all of them.
  const inside = drill !== null && tiles.some((t) => t.group === drill);
  const shown = useMemo(() => (inside ? tiles.filter((t) => t.group === drill).map((t) => ({ ...t, group: '' })) : tiles), [tiles, inside, drill]);
  const steps = useMemo(() => scaled(stepsOf(view), settings.intensity), [view, settings.intensity]);
  const look = useMemo(() => ({ steps, logos: settings.logos, figures: settings.figures }), [steps, settings.logos, settings.figures]);
  const counts = useMemo(() => breadth(shown), [shown]);

  useEffect(() => {
    const onChange = () => document.fullscreenElement === null && setFull(false);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  const toggleFull = () => {
    setFull(!full);
    // Without full screen from the browser the map still fills the window.
    void (full ? (document.fullscreenElement === null ? undefined : document.exitFullscreen()) : document.documentElement.requestFullscreen())?.catch(() => undefined);
  };

  const open = (tile: Tile) => {
    if (tile.instrument === null) return;
    if (full) toggleFull();
    onOpen(tile.instrument);
  };
  const title = KIND_LABELS[universe.kind];
  const sources = `${map.source}${map.at === null ? '' : `, ${time.format(map.at)}`}`;

  const snapshot = async (to: 'file' | 'clipboard') => {
    const ratio = Math.max(2, window.devicePixelRatio);
    const picture = handle.current?.picture(ratio) ?? null;
    if (picture === null) return;
    const details = [universe.label, inside ? drill : null, COLOR_LABELS[view.color].replace(', %', ''), sizeLabel(view, view.size)].filter((x) => x !== null).join(', ');
    const blob = composeHeatmap(picture, ratio, title, details, sources, steps);
    try {
      if (to === 'clipboard') {
        // The promise goes in as it is: Safari only allows the clipboard within the click.
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        notice('Copied the heatmap as an image');
      } else downloadFile(new Uint8Array(await (await blob).arrayBuffer()), `${view.universe.replace(':', '-')}-heatmap-${new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-')}.png`, 'image/png');
    } catch (error) {
      notice(`The image could not be ${to === 'clipboard' ? 'copied' : 'saved'}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const siblings = universe.kind === 'mine' ? [] : UNIVERSES.filter((u) => u.kind === universe.kind);
  const files = stored.filter((u) => u.universe !== 'lake');
  const isMap = settings.mode === 'map';
  return (
    <section data-testid="heatmap-page" data-universe={view.universe} data-tiles={shown.length} aria-label={title} className={cn('flex min-h-0 flex-col bg-canvas', full ? 'fixed inset-0 z-40' : 'size-full')}>
      <header className="relative flex h-16 shrink-0 items-center gap-2 pr-4 pl-3 phone:pr-3 phone:pl-1.5">
        <Menu modal={false}>
          <MenuTrigger asChild>
            <button type="button" data-testid="heatmap-kind" className="flex h-11 min-w-0 items-center gap-2 rounded-lg px-2.5 text-[27px] font-semibold tracking-[-0.01em] phone:text-[24px] text-ink hover:bg-panel-raised data-[state=open]:bg-panel-raised">
              <h1 className="truncate">{title}</h1>
              <ChevronDown className="size-5 shrink-0" />
            </button>
          </MenuTrigger>
          <MenuContent className="w-64">
            <MenuRadioGroup value={universe.kind} onValueChange={(kind) => change({ universe: (UNIVERSES.find((u) => u.kind === kind) ?? universe).id })}>
              {KINDS.map((kind) => (
                <MenuRadioItem key={kind} value={kind} data-testid={`heatmap-kind-${kind}`}>
                  {KIND_LABELS[kind]}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
            {files.length > 0 && (
              <>
                <MenuSeparator />
                <MenuLabel>Snapshots in the lake</MenuLabel>
                <MenuRadioGroup value={view.universe} onValueChange={(id) => change({ universe: id as UniverseId })}>
                  {files.map((u) => (
                    <MenuRadioItem key={u.universe} value={`stored:${u.universe}`} data-testid={`heatmap-stored-${u.universe}`}>
                      <span className="flex-1">{universeOf(`stored:${u.universe}`).label}</span>
                      <span className="text-[12px] text-ink-faint">{day.format(u.as_of)}</span>
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </>
            )}
          </MenuContent>
        </Menu>
        <div className="flex-1" />
        <FindBox tiles={shown} onFind={(tile) => (isMap ? handle.current?.find(tile.id) : open(tile))} />
        <Menu modal={false}>
          <Tip label="Take a snapshot">
            <MenuTrigger asChild>
              <button type="button" data-testid="heatmap-snapshot" aria-label="Take a snapshot" disabled={!isMap || shown.length === 0} className={cn(SQUARE, 'phone:hidden')}>
                <Camera className="size-5" strokeWidth={1.5} />
              </button>
            </MenuTrigger>
          </Tip>
          <MenuContent align="end">
            <MenuItem data-testid="heatmap-snapshot-file" onSelect={() => void snapshot('file')}>
              <Download />
              Download image
            </MenuItem>
            <MenuItem onSelect={() => void snapshot('clipboard')}>
              <Copy />
              Copy image
            </MenuItem>
          </MenuContent>
        </Menu>
        <Popover>
          <Tip label="Settings">
            <PopoverTrigger asChild>
              <button type="button" data-testid="heatmap-settings" aria-label="Heatmap settings" className={SQUARE}>
                <Hexagon className="size-5" strokeWidth={1.5} />
              </button>
            </PopoverTrigger>
          </Tip>
          <PopoverContent align="end" className="w-[320px] p-2">
            <SwitchRow label="Logos" on={settings.logos} onChange={(logos) => change({ logos })} testId="heatmap-logos" />
            <SwitchRow label="Figures" on={settings.figures} onChange={(figures) => change({ figures })} testId="heatmap-figures" />
            {(universe.kind === 'stocks' || universe.kind === 'etfs') && (
              <SwitchRow label="Symbols without a price" hint="Shown as grey tiles" on={settings.filters.unpriced} onChange={(unpriced) => change({ filters: { ...settings.filters, unpriced } })} testId="heatmap-unpriced" />
            )}
            {(universe.kind === 'crypto' || view.universe === 'binance') && (
              <SwitchRow label="Stablecoins" on={settings.filters.pegged} onChange={(pegged) => change({ filters: { ...settings.filters, pegged } })} testId="heatmap-pegged" />
            )}
            {universe.kind === 'crypto' && <SwitchRow label="Bitcoin" on={settings.filters.bitcoin} onChange={(bitcoin) => change({ filters: { ...settings.filters, bitcoin } })} testId="heatmap-bitcoin" />}
            <div className="flex min-h-9 items-center gap-3 px-2 text-[13px]">
              <span className="flex-1">Color intensity</span>
              <div role="radiogroup" aria-label="Color intensity" className="flex rounded-md bg-panel-hover p-0.5">
                {INTENSITIES.map((i) => (
                  <button key={i} type="button" role="radio" aria-checked={settings.intensity === i} data-testid={`heatmap-intensity-${i}`} className="tnum h-6 rounded px-2 text-[12.5px] text-ink-muted hover:text-ink aria-checked:bg-edge-strong aria-checked:text-ink" onClick={() => change({ intensity: i })}>
                    {i}×
                  </button>
                ))}
              </div>
            </div>
            <div className="mt-1 border-t border-panel-edge px-2 pt-2.5 pb-1.5 text-[13px]">
              <MarketImport
                store={store}
                label="Import a snapshot file"
                testId="heatmap-import"
                onImported={(table) => {
                  onWritten();
                  if (table !== 'market_snapshot') return;
                  void store?.universes().then((all) => {
                    const newest = [...all].sort((a, b) => b.as_of - a.as_of)[0];
                    if (newest !== undefined) change({ universe: `stored:${newest.universe}` });
                  });
                }}
              />
            </div>
          </PopoverContent>
        </Popover>
        <Tip label={full ? 'Leave full screen' : 'Full screen'}>
          <button type="button" data-testid="heatmap-fullscreen" aria-label={full ? 'Leave full screen' : 'Full screen'} aria-pressed={full} className={cn(SQUARE, 'phone:hidden')} onClick={toggleFull}>
            {full ? <Shrink className="size-5" strokeWidth={1.5} /> : <Expand className="size-5" strokeWidth={1.5} />}
          </button>
        </Tip>
      </header>

      <div className="no-scrollbar flex h-14 shrink-0 items-center gap-2 overflow-x-auto border-b border-panel-edge px-5 pb-1.5 phone:px-3">
        {siblings.length > 1 ? (
          <Picker testId="heatmap-universe" label="Market" value={view.universe} options={siblings.map((u) => [u.id, u.label])} onPick={(id) => change({ universe: id })} outlined />
        ) : (
          <span className="flex h-9 shrink-0 items-center rounded-lg border border-edge-strong px-3.5 text-[15px]">{universe.label}</span>
        )}
        <span className="mx-1 h-6 w-px shrink-0 bg-edge-strong" aria-hidden="true" />
        <Picker testId="heatmap-size" label="Size" icon={Expand} value={view.size} options={universe.sizes.map((s) => [s, sizeLabel(view, s)])} onPick={(size) => setView({ size })} />
        <Picker testId="heatmap-color" label="Color" icon={Palette} value={view.color} options={universe.colors.map((c) => [c, COLOR_LABELS[c]])} onPick={(color) => setView({ color })} />
        {universe.groups.length > 1 && <Picker testId="heatmap-group" label="Group" icon={Shapes} value={view.group} options={universe.groups.map((g) => [g, GROUP_LABELS[g]])} onPick={(group) => setView({ group })} />}
        <div className="flex-1" />
        <div role="radiogroup" aria-label="Show as" className="flex shrink-0 rounded-lg bg-panel-raised p-0.5 text-[14px]">
          {(['map', 'table'] as const).map((mode) => (
            <button key={mode} type="button" role="radio" aria-checked={settings.mode === mode} data-testid={`heatmap-mode-${mode}`} className="h-8 rounded-md px-3.5 text-ink-muted hover:text-ink aria-checked:bg-edge-strong aria-checked:text-ink" onClick={() => change({ mode })}>
              {mode === 'map' ? 'Map' : 'Table'}
            </button>
          ))}
        </div>
      </div>

      {inside && (
        <div className="flex h-10 shrink-0 items-center gap-1 px-3 text-[14px]">
          <button type="button" data-testid="heatmap-back" className="flex h-8 items-center gap-1 rounded-md pr-2.5 pl-1.5 text-ink-muted hover:bg-panel-raised hover:text-ink" onClick={() => setDrill(null)}>
            <ChevronLeft className="size-4" />
            {universe.label}
          </button>
          <span className="font-medium">{drill}</span>
          <span className={cn('tnum ml-1.5', toneOf(counts.average))}>{formatFigure(counts.average)}</span>
        </div>
      )}

      <div className={cn('relative min-h-0 flex-1', isMap && 'px-1.5 pt-1.5')}>
        {shown.length === 0 ? (
          <Waiting map={map} universe={universe.label} onImport={() => document.getElementById('heatmap-import-empty')?.click()} />
        ) : isMap ? (
          <HeatmapMap ref={handle} tiles={shown} look={look} step={step} label={`${title}, ${universe.label}`} mapKey={`${view.universe} ${view.group} ${view.size} ${inside ? drill : ''}`} onOpenGroup={setDrill} onOpenTile={open} onZoomed={setZoomed} />
        ) : (
          <HeatmapTable tiles={shown} view={view} onOpen={open} />
        )}
        {map.wantsFile && (
          // Mounted beside the button that opens it, so that its answer has a place to appear.
          <span className="sr-only">
            <MarketImport store={store} label="Import holdings" testId="heatmap-import-empty" onImported={onWritten} />
          </span>
        )}
      </div>

      <footer className="flex h-14 shrink-0 items-end gap-5 px-1.5 pr-4 phone:h-auto phone:flex-col-reverse phone:items-stretch phone:gap-0 phone:pr-1.5">
        {isMap && <Legend steps={steps} value={step} onPick={(s) => setStep(step === s ? null : s)} />}
        <div className="flex h-14 min-w-0 flex-1 items-center justify-end gap-4 text-[13px] text-ink-muted phone:h-11 phone:flex-none phone:justify-between phone:gap-2 phone:pl-1.5">
          {shown.length > 0 && (
            <p data-testid="heatmap-breadth" className="tnum hidden shrink-0 gap-3 @[1000px]:flex">
              <span>
                <span className="text-up">{counts.up.toLocaleString('en-US')}</span> up
              </span>
              <span>
                <span className="text-down">{counts.down.toLocaleString('en-US')}</span> down
              </span>
              <span>
                average <span className={toneOf(counts.average)}>{formatFigure(counts.average)}</span>
              </span>
            </p>
          )}
          <Status map={map} kind={universe.kind} sources={sources} filtered={map.data?.hidden ?? 0} />
          {isMap && (
            <div className="flex shrink-0 items-center rounded-lg bg-panel-raised phone:hidden">
              <Tip label="Zoom out" shortcut="−">
                <button type="button" data-testid="heatmap-zoom-out" aria-label="Zoom out" disabled={!zoomed} className={ZOOM} onClick={() => handle.current?.zoom(1 / 1.8)}>
                  <Minus className="size-4" />
                </button>
              </Tip>
              <Tip label="Whole map" shortcut="0">
                <button type="button" data-testid="heatmap-zoom-whole" aria-label="Whole map" disabled={!zoomed} className={ZOOM} onClick={() => handle.current?.whole()}>
                  <Shrink className="size-4" />
                </button>
              </Tip>
              <Tip label="Zoom in" shortcut="+">
                <button type="button" data-testid="heatmap-zoom-in" aria-label="Zoom in" className={ZOOM} onClick={() => handle.current?.zoom(1.8)}>
                  <Plus className="size-4" />
                </button>
              </Tip>
            </div>
          )}
        </div>
      </footer>
    </section>
  );
}

const SQUARE = 'grid size-10 shrink-0 place-items-center rounded-lg border border-edge-strong text-ink hover:bg-panel-raised disabled:opacity-40 data-[state=open]:bg-panel-raised';
const ZOOM = 'grid size-9 place-items-center rounded-lg text-ink hover:bg-panel-hover disabled:text-ink-faint disabled:hover:bg-transparent';

/** A choice of the toolbar, written as what is chosen. */
function Picker<T extends string>({ testId, label, icon: Icon, value, options, onPick, outlined = false }: { testId: string; label: string; icon?: LucideIcon; value: T; options: readonly (readonly [T, string])[]; onPick: (value: T) => void; outlined?: boolean }) {
  const chosen = options.find(([id]) => id === value)?.[1] ?? value;
  return (
    <Menu modal={false}>
      <MenuTrigger asChild>
        <button
          type="button"
          data-testid={testId}
          data-value={value}
          aria-label={`${label}: ${chosen}`}
          className={cn('flex h-9 shrink-0 items-center gap-2 rounded-lg px-3 text-[15px] whitespace-nowrap text-ink hover:bg-panel-raised data-[state=open]:bg-panel-raised', outlined && 'border border-edge-strong')}
        >
          {Icon !== undefined && <Icon className="size-[18px] text-ink-muted" strokeWidth={1.6} />}
          {chosen}
          <ChevronDown className="size-4 text-ink-muted" />
        </button>
      </MenuTrigger>
      <MenuContent className="min-w-52">
        <MenuLabel>{label}</MenuLabel>
        <MenuRadioGroup value={value} onValueChange={(v) => onPick(v as T)}>
          {options.map(([id, text]) => (
            <MenuRadioItem key={id} value={id} data-testid={`${testId}-${id}`}>
              {text}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}

/** The seven colours with their figures; one of them picked dims every other tile. */
function Legend({ steps, value, onPick }: { steps: Steps; value: number | null; onPick: (step: number) => void }) {
  return (
    <div role="group" aria-label="Color scale" data-testid="heatmap-legend" className="tnum flex shrink-0 gap-px text-center text-[12.5px] phone:pb-1">
      {HEAT.map((color, i) => {
        const at = i - 3;
        const label = stepLabel(at === 0 ? 0 : (steps[Math.abs(at) - 1] ?? 0) * Math.sign(at));
        return (
          <button
            key={color}
            type="button"
            data-testid="heatmap-step"
            data-step={at}
            aria-pressed={value === at}
            aria-label={`Only tiles around ${label}`}
            title={`Only tiles around ${label}`}
            className={cn('w-[clamp(40px,4.4cqw,72px)] pt-2 transition-opacity phone:min-w-0 phone:flex-1', value !== null && value !== at ? 'text-ink-faint opacity-45 hover:opacity-100' : 'text-ink')}
            onClick={() => onPick(at)}
          >
            {label}
            <span className="mt-1.5 block h-2.5" style={{ background: color }} />
          </button>
        );
      })}
    </div>
  );
}

/** Finds a market on the map by its symbol or name. */
function FindBox({ tiles, onFind }: { tiles: readonly Tile[]; onFind: (tile: Tile) => void }) {
  const [text, setText] = useState('');
  const [at, setAt] = useState(0);
  /** On a phone it is a button that opens over the whole header. */
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const openField = () => {
    // Safari brings the keyboard up only for a focus within the tap itself.
    flushSync(() => setOpen(true));
    input.current?.focus();
  };
  const query = text.trim().toLowerCase();
  const found = useMemo(() => {
    if (query === '') return [];
    const ticker = tickerOf(query);
    const rank = (t: Tile) => (tickerOf(t.label) === ticker ? 0 : ticker !== '' && tickerOf(t.label).startsWith(ticker) ? 1 : t.name.toLowerCase().startsWith(query) ? 2 : t.name.toLowerCase().includes(query) ? 3 : 4);
    return tiles
      .map((t) => ({ t, rank: rank(t) }))
      .filter((r) => r.rank < 4)
      .sort((a, b) => a.rank - b.rank || b.t.size - a.t.size)
      .slice(0, 8)
      .map((r) => r.t);
  }, [tiles, query]);
  const pick = (tile: Tile | undefined) => {
    if (tile === undefined) return;
    setText('');
    input.current?.blur();
    onFind(tile);
  };
  return (
    <>
      <button type="button" data-testid="heatmap-find-open" aria-label="Find on the map" className={cn(SQUARE, 'hidden phone:grid')} onClick={openField}>
        <Search className="size-5" strokeWidth={1.5} />
      </button>
      <div className={cn('relative w-[clamp(150px,20cqw,240px)] shrink-0 phone:absolute phone:inset-x-3 phone:z-20 phone:w-auto phone:rounded-lg phone:bg-canvas', !open && 'phone:hidden')}>
        <Search className="pointer-events-none absolute top-1/2 left-3 size-[18px] -translate-y-1/2 text-ink-muted" strokeWidth={1.6} />
        <input
          ref={input}
          data-testid="heatmap-find"
          role="combobox"
          aria-expanded={found.length > 0}
          aria-controls="heatmap-found"
          aria-label="Find on the map"
          placeholder="Find a symbol"
          value={text}
          className="h-10 w-full rounded-lg border border-edge-strong bg-transparent pr-8 pl-10 text-[14px] text-ink outline-none placeholder:text-ink-faint focus:border-ink-faint"
          onChange={(e) => {
            setText(e.target.value);
            setAt(0);
          }}
          onBlur={() =>
            window.setTimeout(() => {
              if (document.activeElement === input.current) return;
              setText('');
              setOpen(false);
            }, 150)
          }
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') setAt((n) => Math.min(found.length - 1, n + 1));
            else if (e.key === 'ArrowUp') setAt((n) => Math.max(0, n - 1));
            else if (e.key === 'Enter') pick(found[at]);
            else if (e.key === 'Escape') setText('');
            else return;
            e.preventDefault();
          }}
        />
        {text !== '' && (
          <button type="button" aria-label="Clear" className="absolute top-1/2 right-1.5 grid size-7 -translate-y-1/2 place-items-center rounded text-ink-muted hover:text-ink" onClick={() => setText('')}>
            <X className="size-4" />
          </button>
        )}
        {query !== '' && (
          <div id="heatmap-found" role="listbox" aria-label="Found" className="absolute top-11 right-0 left-0 z-50 min-w-64 rounded-xl border border-edge-strong bg-panel-raised p-1 shadow-[0_12px_32px_rgb(0_0_0/0.55)]">
            {found.length === 0 && <p className="px-2.5 py-2 text-[13px] text-ink-muted">Nothing on this map matches.</p>}
            {found.map((t, i) => (
              <button
                key={t.id}
                type="button"
                role="option"
                aria-selected={i === at}
                data-testid="heatmap-found"
                data-symbol={t.id}
                className="flex h-10 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13.5px] aria-selected:bg-panel-hover"
                onPointerEnter={() => setAt(i)}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => pick(t)}
              >
                <TileMark tile={t} size={24} />
                <span className="font-medium">{t.label}</span>
                <span className="min-w-0 flex-1 truncate text-ink-muted">{t.name}</span>
                <span className={cn('tnum', toneOf(t.value))}>{formatFigure(t.value)}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

type MapState = ReturnType<typeof useMapData>;

/** Seconds until `at`, counted down. */
function useCountdown(at: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === null) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [at]);
  return at === null ? null : Math.max(0, Math.ceil((at - now) / 1000));
}

/** Where the figures come from and what is missing, with a button that asks again. */
function Status({ map, kind, sources, filtered }: { map: MapState; kind: MapKind; sources: string; filtered: number }) {
  const seconds = useCountdown(map.waitingUntil);
  const { data } = map;
  const notes: ReactNode[] = [];
  if (kind === 'stocks') notes.push('Live prices come from tokenized shares on CoinGecko, which trade around the clock and can differ slightly from the exchange. Members, sectors and weights come from the iShares fund that tracks the index.');
  if (kind === 'etfs') notes.push('Prices come from tokenized ETFs on CoinGecko. Tile size is what was issued on chain, not the size of the fund. Asset classes are read from the names of the funds.');
  if (map.closesOf !== null) notes.push(`Stocks without a live price show the last session instead: closing prices of ${day.format(map.closesOf)}, from the fund's daily file.`);
  if (data !== null && data.unpriced.count > 0) notes.push(`${plural(data.unpriced.count, 'symbol')} (${data.unpriced.share < 0.01 ? 'under 1' : (data.unpriced.share * 100).toFixed(0)}% by size) ${data.unpriced.count === 1 ? 'has' : 'have'} no free price at the moment.`);
  if (filtered > 0) notes.push(`${plural(filtered, 'market')} hidden by the settings.`);
  return (
    <div className="flex min-w-0 items-center gap-1">
      {map.error !== null && data !== null && (
        <span data-testid="heatmap-error" className="truncate text-warn" title={map.error}>
          {map.error}
        </span>
      )}
      <span data-testid="heatmap-source" className="truncate">
        {seconds !== null ? `CoinGecko is busy, asking again in ${seconds} s` : map.loading ? 'Updating…' : sources}
      </span>
      {notes.length > 0 && (
        <Popover>
          <PopoverTrigger asChild>
            <button type="button" data-testid="heatmap-about" aria-label="About these figures" className="grid size-8 shrink-0 place-items-center rounded-md hover:bg-panel-raised hover:text-ink">
              <Info className="size-4" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="end" className="flex w-80 flex-col gap-2 p-3.5 text-[13px] leading-relaxed text-ink">
            {notes.map((n, i) => (
              <p key={i}>{n}</p>
            ))}
          </PopoverContent>
        </Popover>
      )}
      <Tip label="Refresh">
        <button type="button" data-testid="heatmap-refresh" aria-label="Refresh" disabled={map.loading} className="grid size-8 shrink-0 place-items-center rounded-md hover:bg-panel-raised hover:text-ink disabled:opacity-50" onClick={map.refresh}>
          <RefreshCw className={cn('size-4', map.loading && 'animate-spin')} />
        </button>
      </Tip>
    </div>
  );
}

/** Tile sizes of a map that is still loading. */
const GHOSTS = squarify(
  Array.from({ length: 34 }, (_, i) => ({ item: i, weight: 0.86 ** i + 0.012 })),
  { x: 0, y: 0, w: 160, h: 90 },
);

/** Before there is a map: its outline while the figures load, or what went wrong and what to do. */
function Waiting({ map, universe, onImport }: { map: MapState; universe: string; onImport: () => void }) {
  const seconds = useCountdown(map.waitingUntil);
  const empty = map.data !== null;
  if (!empty && (map.loading || map.error === null)) {
    return (
      <div data-testid="heatmap-loading" role="status" className="relative size-full">
        {GHOSTS.map(({ item, rect }) => (
          <div key={item} className="absolute animate-pulse rounded-[2px] border border-canvas bg-panel-raised" style={{ left: `${rect.x / 1.6}%`, top: `${rect.y / 0.9}%`, width: `${rect.w / 1.6}%`, height: `${rect.h / 0.9}%`, animationDelay: `${item * 40}ms` }} />
        ))}
        <p className="absolute inset-x-0 top-1/2 mx-auto w-fit -translate-y-1/2 rounded-lg bg-canvas/85 px-4 py-2.5 text-[14px] text-ink">
          {seconds === null ? `Loading ${universe}` : `CoinGecko answers a few requests a minute. Asking again in ${seconds} s.`}
        </p>
      </div>
    );
  }
  return (
    <div data-testid="heatmap-empty" className="flex size-full flex-col items-center justify-center gap-3 px-6 text-center">
      <CircleDot className="size-8 text-ink-faint" strokeWidth={1.4} />
      <h2 className="text-[17px] font-semibold">{empty ? 'Nothing to show on this map' : 'The figures could not be loaded'}</h2>
      <p className="max-w-md text-[14px] leading-relaxed text-ink-muted">
        {empty ? 'No market has a figure for these choices. Pick another size or color.' : map.wantsFile ? `${map.error}. The members of the index can also come from a file: download the holdings of the iShares fund and import it here.` : `${map.error}.`}
      </p>
      <div className="flex gap-2">
        <button type="button" data-testid="heatmap-retry" className="h-9 rounded-lg bg-ink px-4 text-[13.5px] font-semibold text-canvas hover:bg-accent-strong" onClick={map.refresh}>
          Try again
        </button>
        {map.wantsFile && (
          <button type="button" className="h-9 rounded-lg bg-panel-raised px-4 text-[13.5px] hover:bg-panel-hover" onClick={onImport}>
            Import holdings
          </button>
        )}
      </div>
    </div>
  );
}
