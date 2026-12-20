import { Copy, Lock, LockOpen, PencilLine, Trash2 } from 'lucide-react';

import { DRAWING_LABELS, type Drawing } from '../drawings/model.ts';
import { Tip } from '../ui/primitives.tsx';

interface DrawingQuickBarProps {
  drawing: Drawing;
  locked: boolean;
  onEdit?: (() => void) | undefined;
  onClone?: (() => void) | undefined;
  onToggleLock?: (() => void) | undefined;
  onDelete?: (() => void) | undefined;
}

const BUTTON = 'grid size-7 place-items-center rounded text-ink-muted hover:bg-panel-hover hover:text-ink disabled:opacity-40';

/** The floating toolbar of the selected drawing: edit a note, clone, lock and delete. */
export function DrawingQuickBar({ drawing, locked, onEdit, onClone, onToggleLock, onDelete }: DrawingQuickBarProps) {
  return (
    <div
      data-testid="drawing-quickbar"
      data-drawing={drawing.id}
      role="toolbar"
      aria-label={`${DRAWING_LABELS[drawing.kind]} tools`}
      className="absolute top-2 left-1/2 z-[3] flex -translate-x-1/2 items-center gap-0.5 rounded-md border border-edge-strong bg-panel-raised/95 p-0.5 shadow-lg shadow-black/40 backdrop-blur-sm"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <span className="px-2 text-[12px] text-ink-muted">{DRAWING_LABELS[drawing.kind]}</span>
      {drawing.kind === 'note' && onEdit !== undefined && (
        <Tip label="Edit text">
          <button type="button" data-testid="drawing-edit" aria-label="Edit text" className={BUTTON} disabled={locked} onClick={onEdit}>
            <PencilLine className="size-4" strokeWidth={1.6} />
          </button>
        </Tip>
      )}
      {onClone !== undefined && (
        <Tip label="Clone">
          <button type="button" data-testid="drawing-clone" aria-label="Clone drawing" className={BUTTON} onClick={onClone}>
            <Copy className="size-4" strokeWidth={1.6} />
          </button>
        </Tip>
      )}
      {onToggleLock !== undefined && (
        <Tip label={locked ? 'Unlock all drawings' : 'Lock all drawings'}>
          <button
            type="button"
            data-testid="drawing-lock"
            aria-label={locked ? 'Unlock all drawings' : 'Lock all drawings'}
            aria-pressed={locked}
            className={BUTTON}
            onClick={onToggleLock}
          >
            {locked ? <Lock className="size-4 text-accent" strokeWidth={1.6} /> : <LockOpen className="size-4" strokeWidth={1.6} />}
          </button>
        </Tip>
      )}
      {onDelete !== undefined && (
        <Tip label="Delete" shortcut="Del">
          <button type="button" data-testid="drawing-delete" aria-label="Delete drawing" className={`${BUTTON} hover:text-down`} onClick={onDelete}>
            <Trash2 className="size-4" strokeWidth={1.6} />
          </button>
        </Tip>
      )}
    </div>
  );
}
