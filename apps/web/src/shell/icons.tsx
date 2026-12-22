/** Icons Lucide does not have: the brand mark and layout thumbnails (drawing tools and chart types are in `toolIcons.tsx`). */

import type { Layout } from '../workspace/layouts.ts';

interface IconProps {
  className?: string;
}

/**
 * The QuantTerminal mark: a candle whose wick turns into the tail of a Q, drawn on the
 * workstation's accent.
 */
export function BrandMark({ className = 'size-5' }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <rect x="3.5" y="3.5" width="17" height="17" rx="5" stroke="currentColor" strokeWidth="1.6" />
      <rect x="9.5" y="7.5" width="5" height="7.5" rx="1" fill="currentColor" />
      <path d="M12 5.5v2M12 15v2.5l5.5 3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

/** A thumbnail of a pane layout: its cells on its grid. */
export function LayoutIcon({ layout, className = 'size-[18px]' }: IconProps & { layout: Layout }) {
  const gap = 1.5;
  const size = 18;
  const cw = (size - gap * (layout.cols - 1)) / layout.cols;
  const ch = (size - gap * (layout.rows - 1)) / layout.rows;
  return (
    <svg viewBox="-3 -3 24 24" aria-hidden="true" className={className}>
      {layout.cells.map((cell, i) => (
        <rect
          key={i}
          x={cell.col * (cw + gap)}
          y={cell.row * (ch + gap)}
          width={cell.colSpan * cw + (cell.colSpan - 1) * gap}
          height={cell.rowSpan * ch + (cell.rowSpan - 1) * gap}
          rx="1"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
        />
      ))}
    </svg>
  );
}
