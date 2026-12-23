import { useEffect, useRef, useState, type ReactNode } from 'react';

const SHARE_KEY = 'qt.shell.details-share';
const DEFAULT_SHARE = 0.42;
const [LEAST, MOST] = [0.12, 0.85];

function loadShare(): number {
  try {
    const raw = Number.parseFloat(window.localStorage.getItem(SHARE_KEY) ?? '');
    return raw >= LEAST && raw <= MOST ? raw : DEFAULT_SHARE;
  } catch {
    return DEFAULT_SHARE;
  }
}

/** The watchlist over the selected symbol's details, with a bar between them to drag. A double click puts it back. */
export function WatchPanel({ list, details }: { list: ReactNode; details: ReactNode }) {
  const [share, setShare] = useState(loadShare);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    try {
      window.localStorage.setItem(SHARE_KEY, String(share));
    } catch {
      // Storage unavailable: the split lasts for this page.
    }
  }, [share]);
  return (
    <div ref={box} className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col">{list}</div>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize the symbol details"
        data-testid="details-resize"
        className="h-1 shrink-0 cursor-row-resize bg-panel-edge hover:bg-edge-strong active:bg-ink-faint"
        onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
        onPointerMove={(e) => {
          const rect = box.current?.getBoundingClientRect();
          if (rect === undefined || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
          setShare(Math.min(MOST, Math.max(LEAST, (rect.bottom - e.clientY) / rect.height)));
        }}
        onDoubleClick={() => setShare(DEFAULT_SHARE)}
      />
      <div className="min-h-0 shrink-0" style={{ height: `${share * 100}%` }}>
        {details}
      </div>
    </div>
  );
}
