import { useMemo, useState, type ChangeEvent } from 'react';

import { ChartPane } from './chart/ChartPane.tsx';
import { loadBars, type LoadResult } from './data/loadBars.ts';

const EMPTY: LoadResult = { series: [], rejected: [] };

/**
 * Phase 1 workspace shell: load a NormalizedBar JSON export, validate it with the SDK and chart
 * it. The 1-16 pane grid, DuckDB-WASM lake and indicator engine arrive in Phase 3.
 */
export function App() {
  const [result, setResult] = useState<LoadResult>(EMPTY);
  const [fileName, setFileName] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  const active = useMemo(
    () => result.series.find((s) => s.key === selected) ?? result.series[0],
    [result, selected],
  );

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
      </header>
      <main className="min-h-0 flex-1">{active ? <ChartPane bars={active.bars} /> : <EmptyState />}</main>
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
