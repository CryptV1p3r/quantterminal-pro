import { computeIndicator, indicatorCatalog, loadQuantCore, type IndicatorSpec } from '@quantterminal/quant-wasm';
import { useEffect, useMemo, useState, type ChangeEvent } from 'react';

import { ChartPane, type ChartIndicator } from './chart/ChartPane.tsx';
import { loadBars, type LoadResult } from './data/loadBars.ts';
import { groupByCategory, toBarArrays } from './indicators/series.ts';

const EMPTY: LoadResult = { series: [], rejected: [] };

type CoreState = { status: 'loading' } | { status: 'ready'; catalog: readonly IndicatorSpec[] } | { status: 'failed'; error: string };

/**
 * Phase 1 workspace shell: load a NormalizedBar JSON export, validate it with the SDK, chart
 * it, and draw any catalog indicator (default parameters) computed by the Rust core in
 * WebAssembly. The 1-16 pane grid, indicator settings and DuckDB-WASM lake arrive in Phase 3.
 */
export function App() {
  const [result, setResult] = useState<LoadResult>(EMPTY);
  const [fileName, setFileName] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [core, setCore] = useState<CoreState>({ status: 'loading' });
  const [indicatorId, setIndicatorId] = useState('');

  useEffect(() => {
    let live = true;
    loadQuantCore()
      .then(() => live && setCore({ status: 'ready', catalog: indicatorCatalog() }))
      .catch((error: unknown) => live && setCore({ status: 'failed', error: String(error) }));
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

  async function onFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (file === undefined) return;
    const loaded = loadBars(await file.text());
    setFileName(file.name);
    setResult(loaded);
    setSelected(loaded.series[0]?.key ?? null);
  }

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-4 border-b border-panel-edge px-4 py-2 text-sm">
        <span className="font-semibold tracking-wide">QuantTerminal Pro</span>
        <label className="cursor-pointer rounded border border-panel-edge px-2 py-1 hover:bg-panel-edge">
          Open bars (JSON)
          <input data-testid="file-input" type="file" accept="application/json,.json" className="hidden" onChange={onFile} />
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
      Open a JSON array of NormalizedBar rows to chart it.
    </div>
  );
}
