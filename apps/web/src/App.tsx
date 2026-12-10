import { computeIndicator, indicatorCatalog, loadQuantCore, type IndicatorSpec } from '@quantterminal/quant-wasm';
import { EXPORT_FORMATS, FILE_SUFFIXES, type DataLake, type ExportFormat, type NormalizedBar } from '@quantterminal/sdk';
import { useEffect, useMemo, useState, type ChangeEvent } from 'react';

import { ChartPane, type ChartIndicator } from './chart/ChartPane.tsx';
import type { BrowserLake } from './data/browserLake.ts';
import { downloadFile } from './data/download.ts';
import { groupSeries, loadBars, type BarSeries, type LoadResult } from './data/loadBars.ts';
import { groupByCategory, toBarArrays } from './indicators/series.ts';

const EMPTY: LoadResult = { series: [], rejected: [] };
const FORMAT_LABELS: Record<ExportFormat, string> = { csv: 'CSV', parquet: 'Parquet', arrow: 'Arrow' };
const IMPORT_ACCEPT = EXPORT_FORMATS.flatMap((format) => FILE_SUFFIXES[format]).join(',');

type CoreState = { status: 'loading' } | { status: 'ready'; catalog: readonly IndicatorSpec[] } | { status: 'failed'; error: string };
type LakeState = { status: 'opening' } | ({ status: 'ready'; storedBars: number } & BrowserLake) | { status: 'failed'; error: string };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** DuckDB-WASM and Arrow load in their own chunk, so the chart shell renders first. */
const openBrowserLake = async (): Promise<BrowserLake> => (await import('./data/browserLake.ts')).openBrowserLake();

/** Safe file name for a series export, e.g. `ESZ6_cme_1m.csv.gz`. */
function exportName(series: BarSeries, sdkFileName: string): string {
  const bar = series.bars[0] as NormalizedBar;
  const stem = [bar.symbol, bar.venue, bar.timeframe].map((part) => part.replace(/[^A-Za-z0-9._-]+/g, '_')).join('_');
  return `${stem}${sdkFileName.slice(sdkFileName.indexOf('.'))}`;
}

/**
 * Phase 1 workspace shell: load bars (JSON, or CSV/Parquet/Arrow through the lake), validate them
 * with the SDK, keep them in the browser's DuckDB lake (OPFS), chart them, draw any catalog
 * indicator computed by the Rust core in WebAssembly, and export the active series as CSV,
 * Parquet or Arrow. The 1-16 pane grid and indicator settings arrive in Phase 3.
 */
export function App() {
  const [result, setResult] = useState<LoadResult>(EMPTY);
  const [fileName, setFileName] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [core, setCore] = useState<CoreState>({ status: 'loading' });
  const [indicatorId, setIndicatorId] = useState('');
  const [lakeState, setLakeState] = useState<LakeState>({ status: 'opening' });
  const [lakeError, setLakeError] = useState<string | null>(null);
  const [exportFormat, setExportFormat] = useState<ExportFormat>('csv');
  const [activity, setActivity] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    loadQuantCore()
      .then(() => live && setCore({ status: 'ready', catalog: indicatorCatalog() }))
      .catch((error: unknown) => live && setCore({ status: 'failed', error: String(error) }));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    (async () => {
      const opened = await openBrowserLake();
      const stored = await opened.lake.fetch('NormalizedBar');
      if (!live) return;
      setLakeState({ status: 'ready', ...opened, storedBars: stored.length });
      if (stored.length > 0) {
        const series = groupSeries(stored);
        setResult((current) => (current.series.length > 0 ? current : { series, rejected: [] }));
      }
    })().catch((error: unknown) => live && setLakeState({ status: 'failed', error: message(error) }));
    return () => {
      live = false;
    };
  }, []);

  const active = useMemo(
    () => result.series.find((s) => s.key === selected) ?? result.series[0],
    [result, selected],
  );

  const computed = useMemo((): { indicator: ChartIndicator | null; error: string | null } => {
    if (core.status !== 'ready' || active === undefined || indicatorId === '') return { indicator: null, error: null };
    const spec = core.catalog.find((s) => s.id === indicatorId);
    if (spec === undefined) return { indicator: null, error: `unknown indicator ${indicatorId}` };
    try {
      return { indicator: { spec, series: computeIndicator(spec.id, {}, toBarArrays(active.bars)) }, error: null };
    } catch (error) {
      return { indicator: null, error: error instanceof Error ? error.message : String(error) };
    }
  }, [core, active, indicatorId]);

  /** Runs a lake write (waiting for the lake to open), makes it durable, and refreshes the count. */
  async function writeLake(write: (lake: DataLake) => Promise<string>): Promise<void> {
    setLakeError(null);
    try {
      const opened = await openBrowserLake();
      const note = await write(opened.lake);
      if (opened.persistent) await opened.lake.checkpoint();
      const storedBars = await opened.lake.count('NormalizedBar');
      setLakeState({ status: 'ready', ...opened, storedBars });
      setActivity(note);
    } catch (error) {
      setLakeError(message(error));
    }
  }

  async function onFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file === undefined) return;
    const loaded = loadBars(await file.text());
    setFileName(file.name);
    setResult(loaded);
    setSelected(loaded.series[0]?.key ?? null);
    const bars = loaded.series.flatMap((s) => s.bars);
    if (bars.length > 0) {
      await writeLake(async (lake) => `Saved ${await lake.ingest('NormalizedBar', bars)} bars from ${file.name}`);
    }
  }

  async function onImport(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file === undefined) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    await writeLake(async (lake) => {
      const imported = await lake.importFile('NormalizedBar', bytes, { fileName: file.name });
      const series = groupSeries(await lake.fetch('NormalizedBar'));
      setFileName(file.name);
      setResult({ series, rejected: [] });
      return `Imported ${imported} bars from ${file.name}`;
    });
  }

  async function onExport() {
    if (lakeState.status !== 'ready' || active === undefined) return;
    const bar = active.bars[0];
    if (bar === undefined) return;
    setLakeError(null);
    try {
      const file = await lakeState.lake.export('NormalizedBar', {
        format: exportFormat,
        symbols: [bar.symbol],
        venues: [bar.venue],
        where: 'timeframe = ?',
        params: [bar.timeframe],
      });
      const name = exportName(active, file.fileName);
      downloadFile(file.bytes, name, file.mimeType);
      setActivity(`Exported ${file.rows} bars to ${name}`);
    } catch (error) {
      setLakeError(message(error));
    }
  }

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-4 border-b border-panel-edge px-4 py-2 text-sm">
        <span className="font-semibold tracking-wide">QuantTerminal Pro</span>
        <label className="cursor-pointer rounded border border-panel-edge px-2 py-1 hover:bg-panel-edge">
          Open bars (JSON)
          <input data-testid="file-input" type="file" accept="application/json,.json" className="hidden" onChange={onFile} />
        </label>
        <label
          className={`rounded border border-panel-edge px-2 py-1 ${lakeState.status === 'ready' ? 'cursor-pointer hover:bg-panel-edge' : 'opacity-50'}`}
        >
          Import CSV / Parquet / Arrow
          <input
            data-testid="import-input"
            type="file"
            accept={IMPORT_ACCEPT}
            className="hidden"
            disabled={lakeState.status !== 'ready'}
            onChange={onImport}
          />
        </label>
        {result.series.length > 1 && (
          <select
            data-testid="series-select"
            className="rounded border border-panel-edge bg-panel px-2 py-1"
            value={active?.key}
            onChange={(e) => setSelected(e.target.value)}
          >
            {result.series.map((s) => (
              <option key={s.key} value={s.key}>
                {s.key}
              </option>
            ))}
          </select>
        )}
        <select
          data-testid="indicator-select"
          aria-label="Indicator"
          className="rounded border border-panel-edge bg-panel px-2 py-1"
          disabled={core.status !== 'ready'}
          value={indicatorId}
          onChange={(e) => setIndicatorId(e.target.value)}
        >
          <option value="">{core.status === 'ready' ? `Indicators (${core.catalog.length})` : 'Loading indicators…'}</option>
          {core.status === 'ready' &&
            groupByCategory(core.catalog).map(([category, specs]) => (
              <optgroup key={category} label={category}>
                {specs.map((spec) => (
                  <option key={spec.id} value={spec.id}>
                    {spec.name}
                  </option>
                ))}
              </optgroup>
            ))}
        </select>
        <span data-testid="status" className="text-ink-muted">
          {active
            ? `${active.bars.length} bars · ${active.key}${fileName ? ` · ${fileName}` : ''}`
            : 'No data loaded'}
        </span>
        <span data-testid="lake-status" className="text-ink-muted" title={lakeState.status === 'ready' ? (lakeState.notice ?? '') : ''}>
          {lakeState.status === 'opening' && 'Opening lake…'}
          {lakeState.status === 'failed' && `Lake unavailable: ${lakeState.error}`}
          {lakeState.status === 'ready' &&
            (lakeState.persistent
              ? `Lake: ${lakeState.storedBars} bars saved in this browser`
              : `Lake: ${lakeState.storedBars} bars in memory only, not saved`)}
        </span>
        <span className="flex items-center gap-1">
          <select
            data-testid="export-format"
            aria-label="Export format"
            className="rounded border border-panel-edge bg-panel px-2 py-1"
            value={exportFormat}
            onChange={(e) => setExportFormat(e.target.value as ExportFormat)}
          >
            {EXPORT_FORMATS.map((format) => (
              <option key={format} value={format}>
                {FORMAT_LABELS[format]}
              </option>
            ))}
          </select>
          <button
            data-testid="export-button"
            type="button"
            className="rounded border border-panel-edge px-2 py-1 hover:bg-panel-edge disabled:opacity-50"
            disabled={lakeState.status !== 'ready' || active === undefined}
            onClick={onExport}
          >
            Export
          </button>
        </span>
        {activity !== null && (
          <span data-testid="lake-activity" className="text-ink-muted">
            {activity}
          </span>
        )}
        {lakeError !== null && (
          <span data-testid="lake-error" className="text-down">
            {lakeError}
          </span>
        )}
        {result.rejected.length > 0 && (
          <span data-testid="rejected" className="text-down" title={result.rejected.map((r) => `#${r.index}: ${r.reason}`).join('\n')}>
            {result.rejected.length} rejected
          </span>
        )}
        {computed.indicator && (
          <span data-testid="indicator-status" className="text-ink-muted">
            {computed.indicator.spec.name}: {computed.indicator.series.map((s) => s.name).join(', ')}
          </span>
        )}
        {(computed.error ?? (core.status === 'failed' ? core.error : null)) !== null && (
          <span data-testid="indicator-error" className="text-down">
            {computed.error ?? (core.status === 'failed' ? core.error : '')}
          </span>
        )}
      </header>
      <main className="min-h-0 flex-1">
        {active ? <ChartPane bars={active.bars} indicator={computed.indicator} /> : <EmptyState />}
      </main>
    </div>
  );
}

function EmptyState() {
  return (
    <div className="flex h-full items-center justify-center text-ink-muted">
      Open a JSON array of NormalizedBar rows, or import CSV, Parquet or Arrow, to chart it.
    </div>
  );
}
