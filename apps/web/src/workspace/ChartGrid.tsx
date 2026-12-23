import { useRef, type ReactNode } from 'react';

import { boundaries, splitterSegments, template, type Layout } from './layouts.ts';

interface ChartGridProps {
  layout: Layout;
  cols: readonly number[];
  rows: readonly number[];
  active: number;
  /** Shows only the active chart; the others stay behind it, so they come back as they were. */
  maximized: boolean;
  renderPane: (index: number) => ReactNode;
  onResize: (axis: 'cols' | 'rows', index: number, delta: number) => void;
}

/** Percent offset of the start of track `index`. */
function offset(tracks: readonly number[], index: number): number {
  return tracks.slice(0, index).reduce((sum, f) => sum + f, 0) * 100;
}

/**
 * The split-pane grid: panes placed on the layout's tracks, with a splitter on every boundary
 * between tracks that resizes the two tracks beside it.
 */
export function ChartGrid({ layout, cols, rows, active, maximized, renderPane, onResize }: ChartGridProps) {
  const gridRef = useRef<HTMLDivElement>(null);
  const single = layout.cells.length === 1;
  const alone = maximized && !single;

  function startDrag(axis: 'cols' | 'rows', index: number, event: React.PointerEvent<HTMLDivElement>) {
    const grid = gridRef.current;
    if (grid === null) return;
    event.preventDefault();
    const rect = grid.getBoundingClientRect();
    const size = axis === 'cols' ? rect.width : rect.height;
    let last = axis === 'cols' ? event.clientX : event.clientY;
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent) => {
      const at = axis === 'cols' ? e.clientX : e.clientY;
      if (size > 0 && at !== last) onResize(axis, index, (at - last) / size);
      last = at;
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  }

  return (
    <div
      ref={gridRef}
      data-testid="chart-grid"
      data-layout={layout.id}
      data-pane-count={layout.cells.length}
      data-maximized={alone}
      className="relative grid h-full w-full gap-px bg-panel-edge"
      style={{ gridTemplateColumns: template(cols), gridTemplateRows: template(rows) }}
    >
      {layout.cells.map((cell, i) => (
        <div
          // Panes keep their identity across layouts, so their charts survive a layout change.
          key={`pane-${i}`}
          data-testid="grid-cell"
          data-active={i === active}
          className={`min-h-0 min-w-0 overflow-hidden bg-panel ${alone && i === active ? 'absolute inset-0 z-30' : 'relative'} ${i === active && !single && !alone ? 'after:pointer-events-none after:absolute after:inset-0 after:z-20 after:border after:border-ink-muted' : ''}`}
          style={alone && i === active ? undefined : { gridColumn: `${cell.col + 1} / span ${cell.colSpan}`, gridRow: `${cell.row + 1} / span ${cell.rowSpan}` }}
        >
          {renderPane(i)}
        </div>
      ))}
      {!alone && boundaries(cols, 100).flatMap((at, i) =>
        splitterSegments(layout, 'cols', i).map(([from, to]) => (
          <div
            key={`col-${i}-${from}`}
            data-testid="splitter-col"
            role="separator"
            aria-orientation="vertical"
            className="absolute z-20 w-1.5 -translate-x-1/2 cursor-col-resize rounded-full hover:bg-edge-strong"
            style={{ left: `${at}%`, top: `${offset(rows, from)}%`, height: `${offset(rows, to) - offset(rows, from)}%` }}
            onPointerDown={(e) => startDrag('cols', i, e)}
          />
        )),
      )}
      {!alone && boundaries(rows, 100).flatMap((at, i) =>
        splitterSegments(layout, 'rows', i).map(([from, to]) => (
          <div
            key={`row-${i}-${from}`}
            data-testid="splitter-row"
            role="separator"
            aria-orientation="horizontal"
            className="absolute z-20 h-1.5 -translate-y-1/2 cursor-row-resize rounded-full hover:bg-edge-strong"
            style={{ top: `${at}%`, left: `${offset(cols, from)}%`, width: `${offset(cols, to) - offset(cols, from)}%` }}
            onPointerDown={(e) => startDrag('rows', i, e)}
          />
        )),
      )}
    </div>
  );
}
