import { Check, ChevronDown } from 'lucide-react';

import { priceFormatter } from '../chart/priceFormat.ts';
import { cn } from '../ui/cn.ts';
import { Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuTrigger, Tip } from '../ui/primitives.tsx';
import { stepDecimals } from './model.ts';
import type { BookSteps } from './steps.ts';

const SUGGESTED = 'auto';

/** Picks how much price one row covers. */
export function StepMenu({ steps, testId }: { steps: BookSteps; testId: string }) {
  const { step } = steps;
  const label = (s: number) => priceFormatter(stepDecimals(s))(s);
  return (
    <Menu modal={false}>
      <Tip label="Price per row">
        <MenuTrigger asChild>
          <button
            type="button"
            data-testid={testId}
            data-step={step ?? ''}
            disabled={step === null}
            aria-label="Price per row"
            className="tnum flex h-7 items-center gap-1 rounded-md px-2 text-[12px] text-ink-muted hover:bg-panel-hover hover:text-ink disabled:opacity-40 data-[state=open]:bg-panel-hover"
          >
            {step === null ? '–' : label(step)}
            <ChevronDown className="size-3" />
          </button>
        </MenuTrigger>
      </Tip>
      <MenuContent align="end" className="min-w-32">
        <MenuRadioGroup value={steps.automatic ? SUGGESTED : String(step)} onValueChange={(v) => steps.setStep(v === SUGGESTED ? null : Number(v))}>
          <MenuRadioItem value={SUGGESTED}>Suggested</MenuRadioItem>
          {steps.steps.map((s) => (
            <MenuRadioItem key={s} value={String(s)} data-testid={`${testId}-${s}`} className="tnum">
              {label(s)}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}

export type BookState = 'live' | 'loading' | 'stale';
const STATE_TEXT: Record<BookState, string> = { live: 'Every level in step with the exchange', loading: 'Loading the book', stale: 'Connection lost, reconnecting' };

/** Whether the book shown can be trusted right now. */
export function BookStatus({ state, testId }: { state: BookState; testId: string }) {
  return (
    <Tip label={STATE_TEXT[state]}>
      <span data-testid={testId} data-state={state} role="status" aria-label={STATE_TEXT[state]} className={cn('flex items-center gap-1.5 text-[12px]', state === 'live' ? 'text-ink-muted' : 'text-warn')}>
        {state === 'live' ? <Check className="size-3.5" strokeWidth={2} /> : <span className="size-1.5 animate-pulse rounded-full bg-warn" />}
        {state === 'live' ? 'In sync' : state === 'loading' ? 'Loading' : 'Reconnecting'}
      </span>
    </Tip>
  );
}
