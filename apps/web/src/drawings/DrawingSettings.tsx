import { useState } from 'react';

import { localInput, zonedTime } from '../shell/zonedTime.ts';
import { cn } from '../ui/cn.ts';
import { Dialog, DialogContent } from '../ui/primitives.tsx';
import { ColorField, FIELD, FieldRow, LineField, NumberField, SwitchRow } from '../ui/style.tsx';
import { ANCHOR_COUNT, DRAWING_LABELS, FILLED, KIND_PROPS, WITH_TEXT, propOf, styleOf, type Drawing, type DrawingStyle, type PropSpec, type PropValue } from './model.ts';

interface DrawingSettingsProps {
  drawing: Drawing;
  timeZone: string;
  onChange: (drawing: Drawing) => void;
  onClose: () => void;
}

const POINT_NAMES: Partial<Record<Drawing['kind'], readonly string[]>> = {
  long_position: ['Entry', 'Target', 'Stop'],
  short_position: ['Entry', 'Target', 'Stop'],
};

/** Everything about one drawing: its look, the options of its kind, its text and its points. */
export function DrawingSettings({ drawing, timeZone, onChange, onClose }: DrawingSettingsProps) {
  const [before] = useState(drawing);
  const style = styleOf(drawing);
  const options = KIND_PROPS[drawing.kind] ?? [];
  const count = ANCHOR_COUNT[drawing.kind];
  const restyle = (change: Partial<DrawingStyle>) => onChange({ ...drawing, style: { ...drawing.style, ...change } });
  const setProp = (name: string, value: PropValue) => onChange({ ...drawing, props: { ...drawing.props, [name]: value } });
  const reset = () => {
    const { style: _style, props: _props, ...rest } = drawing;
    onChange(rest);
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent title={DRAWING_LABELS[drawing.kind]} dim={false} data-testid="drawing-dialog" data-kind={drawing.kind} className="w-[min(420px,calc(100vw-2rem))]">
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          <FieldRow label="Line">
            <ColorField
              label="Color"
              testId="drawing-dialog-color"
              value={style.color}
              onChange={(color) => restyle({ color })}
              opacity={FILLED.has(drawing.kind) ? { value: style.fill, max: 0.6, onChange: (fill) => restyle({ fill }) } : undefined}
            />
            <LineField label="Width and style" width={style.width} dash={style.dash} onChange={restyle} />
          </FieldRow>
          {options.map((o) => (
            <Option key={o.name} spec={o} value={propOf(drawing, o.name)} onChange={(v) => setProp(o.name, v)} />
          ))}
          {WITH_TEXT.has(drawing.kind) && (
            <>
              <FieldRow label="Text">
                <input
                  aria-label="Text"
                  data-testid="drawing-text"
                  className={cn(FIELD, 'w-56')}
                  maxLength={200}
                  value={drawing.text ?? ''}
                  onChange={(e) => {
                    const { text: _text, ...rest } = drawing;
                    onChange(e.target.value === '' ? rest : { ...rest, text: e.target.value });
                  }}
                />
              </FieldRow>
              <FieldRow label="Text size">
                <NumberField label="Text size" value={style.size} min={8} max={48} step={1} onChange={(size) => restyle({ size })} />
              </FieldRow>
            </>
          )}
          {typeof count === 'number' &&
            drawing.anchors.map((anchor, i) => (
              <FieldRow key={i} label={POINT_NAMES[drawing.kind]?.[i] ?? (drawing.anchors.length === 1 ? 'Point' : `Point ${i + 1}`)}>
                <NumberField
                  label={`Price ${i + 1}`}
                  testId={`anchor-price-${i}`}
                  className="w-24 phone:w-28"
                  value={Number(anchor.price.toPrecision(12))}
                  min={-1e12}
                  max={1e12}
                  step={0.01}
                  onChange={(price) => onChange({ ...drawing, anchors: drawing.anchors.map((a, j) => (j === i ? { ...a, price } : a)) })}
                />
                <input
                  type="datetime-local"
                  aria-label={`Time ${i + 1}`}
                  data-testid={`anchor-time-${i}`}
                  className={cn(FIELD, 'tnum w-44 phone:min-w-0 phone:shrink')}
                  value={localInput(anchor.time, timeZone)}
                  onChange={(e) => {
                    const time = zonedTime(e.target.value, timeZone);
                    if (time !== null) onChange({ ...drawing, anchors: drawing.anchors.map((a, j) => (j === i ? { ...a, time } : a)) });
                  }}
                />
              </FieldRow>
            ))}
          <SwitchRow label="Locked" hint="Cannot be moved or resized" on={drawing.locked === true} onChange={(locked) => onChange({ ...drawing, locked })} testId="drawing-dialog-lock" />
        </div>
        <div className="flex h-13 shrink-0 items-center gap-2 px-4">
          <button type="button" data-testid="settings-reset" className="h-8 rounded-md px-2.5 text-[14px] text-ink-muted hover:bg-panel-hover hover:text-ink" onClick={reset}>
            Defaults
          </button>
          <div className="flex-1" />
          <button
            type="button"
            data-testid="settings-cancel"
            className="h-8 rounded-md bg-panel-hover px-3 text-[14px] hover:bg-edge-strong"
            onClick={() => {
              onChange(before);
              onClose();
            }}
          >
            Cancel
          </button>
          <button type="button" data-testid="settings-done" className="h-8 rounded-md bg-ink px-3.5 text-[14px] font-medium text-canvas hover:bg-accent-strong" onClick={onClose}>
            Done
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Option({ spec, value, onChange }: { spec: PropSpec; value: PropValue; onChange: (value: PropValue) => void }) {
  const testId = `prop-${spec.name}`;
  if (spec.type === 'toggle') return <SwitchRow label={spec.label} on={value === true} onChange={onChange} testId={testId} />;
  if (spec.type === 'number') {
    return (
      <FieldRow label={spec.label}>
        <NumberField label={spec.label} testId={testId} value={Number(value)} min={spec.min} max={spec.max} step={spec.step} onChange={onChange} />
      </FieldRow>
    );
  }
  if (spec.type === 'choice') {
    return (
      <FieldRow label={spec.label}>
        <select aria-label={spec.label} data-testid={testId} className={cn(FIELD, 'w-40')} value={String(value)} onChange={(e) => onChange(e.target.value)}>
          {spec.options.map((o) => (
            <option key={o}>{o}</option>
          ))}
        </select>
      </FieldRow>
    );
  }
  return (
    <FieldRow label={spec.label} hint="Ratios, separated by spaces">
      <input aria-label={spec.label} data-testid={testId} className={cn(FIELD, 'tnum w-56')} value={String(value)} maxLength={200} onChange={(e) => onChange(e.target.value)} />
    </FieldRow>
  );
}
