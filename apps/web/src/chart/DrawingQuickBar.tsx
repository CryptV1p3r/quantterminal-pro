import { Bell, Copy, Lock, LockOpen, PencilLine, Settings2, Trash2 } from 'lucide-react';

import { linesOfDrawing } from '../drawings/levels.ts';
import { DRAWING_LABELS, FILLED, NEEDS_TEXT, styleOf, type Drawing, type DrawingStyle } from '../drawings/model.ts';
import { Tip } from '../ui/primitives.tsx';
import { ColorField, LineField } from '../ui/style.tsx';

interface DrawingQuickBarProps {
  drawing: Drawing;
  /** The workspace-wide lock of every drawing. */
  locked: boolean;
  onEdit?: (() => void) | undefined;
  /** The drawing with a new look or its own lock changed. */
  onChange?: ((drawing: Drawing) => void) | undefined;
  onSettings?: (() => void) | undefined;
  onClone?: (() => void) | undefined;
  /** Asks for an alert when the price reaches the drawing. */
  onAlert?: (() => void) | undefined;
  onDelete?: (() => void) | undefined;
}

const BUTTON = 'grid size-7 shrink-0 place-items-center rounded-md phone:size-10 phone:rounded-full text-ink-muted hover:bg-panel-hover hover:text-ink disabled:opacity-40 aria-pressed:text-ink';

/** The floating toolbar of the selected drawing: colour, line, text, settings, clone, alert, lock and delete. */
export function DrawingQuickBar({ drawing, locked, onEdit, onChange, onSettings, onClone, onAlert, onDelete }: DrawingQuickBarProps) {
  const style = styleOf(drawing);
  const fixed = locked || drawing.locked === true;
  const restyle = (change: Partial<DrawingStyle>) => onChange?.({ ...drawing, style: { ...drawing.style, ...change } });
  return (
    <div
      data-testid="drawing-quickbar"
      data-drawing={drawing.id}
      data-kind={drawing.kind}
      role="toolbar"
      aria-label={`${DRAWING_LABELS[drawing.kind]} tools`}
      className="absolute top-9 right-20 z-[3] flex items-center gap-0.5 rounded-lg bg-panel-raised p-0.5 shadow-lg shadow-black/40 phone:top-auto phone:right-auto phone:bottom-[38px] phone:left-1/2 phone:max-w-[calc(100%-1rem)] phone:-translate-x-1/2 phone:overflow-x-auto phone:rounded-full phone:p-1 @[860px]:top-2"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <span className="hidden px-2 text-[13px] text-ink-muted @[620px]:block">{DRAWING_LABELS[drawing.kind]}</span>
      {onChange !== undefined && (
        <>
          <ColorField
            label="Color"
            testId="drawing-color"
            value={style.color}
            onChange={(color) => restyle({ color })}
            opacity={FILLED.has(drawing.kind) ? { value: style.fill, max: 0.6, onChange: (fill) => restyle({ fill }) } : undefined}
          />
          <LineField label="Line" testId="drawing-line" width={style.width} dash={style.dash} onChange={restyle} />
        </>
      )}
      {NEEDS_TEXT.includes(drawing.kind) && onEdit !== undefined && (
        <Tip label="Edit text">
          <button type="button" data-testid="drawing-edit" aria-label="Edit text" className={BUTTON} disabled={fixed} onClick={onEdit}>
            <PencilLine className="size-4 phone:size-5" strokeWidth={1.6} />
          </button>
        </Tip>
      )}
      {onSettings !== undefined && (
        <Tip label="Settings">
          <button type="button" data-testid="drawing-settings" aria-label="Drawing settings" className={BUTTON} onClick={onSettings}>
            <Settings2 className="size-4 phone:size-5" strokeWidth={1.6} />
          </button>
        </Tip>
      )}
      {onClone !== undefined && (
        <Tip label="Clone">
          <button type="button" data-testid="drawing-clone" aria-label="Clone drawing" className={BUTTON} onClick={onClone}>
            <Copy className="size-4 phone:size-5" strokeWidth={1.6} />
          </button>
        </Tip>
      )}
      {onAlert !== undefined && linesOfDrawing(drawing).length > 0 && (
        <Tip label="Add an alert">
          <button type="button" data-testid="drawing-alert" aria-label="Add an alert on this drawing" className={BUTTON} onClick={onAlert}>
            <Bell className="size-4 phone:size-5" strokeWidth={1.6} />
          </button>
        </Tip>
      )}
      {onChange !== undefined && (
        <Tip label={drawing.locked === true ? 'Unlock' : 'Lock'}>
          <button
            type="button"
            data-testid="drawing-lock"
            aria-label={drawing.locked === true ? 'Unlock drawing' : 'Lock drawing'}
            aria-pressed={drawing.locked === true}
            className={BUTTON}
            onClick={() => onChange({ ...drawing, locked: drawing.locked !== true })}
          >
            {drawing.locked === true ? <Lock className="size-4 phone:size-5" strokeWidth={1.6} /> : <LockOpen className="size-4 phone:size-5" strokeWidth={1.6} />}
          </button>
        </Tip>
      )}
      {onDelete !== undefined && (
        <Tip label="Delete" shortcut="Del">
          <button type="button" data-testid="drawing-delete" aria-label="Delete drawing" className={`${BUTTON} hover:text-down`} onClick={onDelete}>
            <Trash2 className="size-4 phone:size-5" strokeWidth={1.6} />
          </button>
        </Tip>
      )}
    </div>
  );
}
