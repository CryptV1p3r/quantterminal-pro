import { cn } from './cn.ts';

interface SegmentsProps<T extends string> {
  label: string;
  options: readonly { id: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  /** Each choice is `<testId>-<id>`. */
  testId?: string;
}

/** A short row of choices of which one is on. */
export function Segments<T extends string>({ label, options, value, onChange, testId }: SegmentsProps<T>) {
  return (
    <div role="radiogroup" aria-label={label} className="flex w-fit gap-0.5 rounded-lg bg-panel-raised p-0.5">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={value === o.id}
          {...(testId === undefined ? {} : { 'data-testid': `${testId}-${o.id}` })}
          className={cn('h-6 rounded-md px-2 text-[13px] text-ink-muted hover:text-ink', value === o.id && 'bg-edge-strong text-ink')}
          onClick={() => onChange(o.id)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
