import type { MarketStore, MarketTable } from '@quantterminal/sdk';
import { useState, type ChangeEvent } from 'react';

import { importMarketFile } from './importMarket.ts';

interface MarketImportProps {
  store: MarketStore | null;
  label: string;
  testId: string;
  /** Called after a successful import with the table written. */
  onImported: (table: MarketTable) => void;
}

/** A file button importing market Parquet/CSV (or an iShares holdings CSV) into the lake. Its input's id is `testId`, so an empty state's `<label htmlFor>` can open it. */
export function MarketImport({ store, label, testId, onImported }: MarketImportProps) {
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  async function onFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file === undefined || store === null) return;
    try {
      const { table, message } = await importMarketFile(store, file.name, new Uint8Array(await file.arrayBuffer()));
      setNote({ ok: true, text: message });
      onImported(table);
    } catch (error) {
      setNote({ ok: false, text: error instanceof Error ? error.message : String(error) });
    }
  }

  return (
    <span className="flex items-center gap-2">
      <label className={`rounded border border-panel-edge px-2 py-0.5 ${store === null ? 'opacity-40' : 'cursor-pointer hover:bg-panel-edge'}`}>
        {label}
        <input id={testId} data-testid={testId} type="file" accept=".csv,.parquet" className="hidden" disabled={store === null} onChange={onFile} />
      </label>
      {note !== null && (
        <span data-testid={`${testId}-note`} className={note.ok ? 'text-ink-muted' : 'text-down'}>
          {note.text}
        </span>
      )}
    </span>
  );
}
