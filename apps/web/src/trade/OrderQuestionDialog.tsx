import { cn } from '../ui/cn.ts';
import { Dialog, DialogContent } from '../ui/primitives.tsx';
import type { OrderQuestion } from './useOrders.ts';

/** Asks before a change reaches a real account, and before a position is closed. */
export function OrderQuestionDialog({ question, onAnswer }: { question: OrderQuestion | null; onAnswer: (yes: boolean) => void }) {
  return (
    <Dialog open={question !== null} onOpenChange={(open) => !open && onAnswer(false)}>
      {question !== null && (
        <DialogContent data-testid="order-question" title={question.title} className="w-[min(420px,calc(100vw-2rem))]">
          <p className="px-4 pb-4 text-sm text-ink-muted phone:px-5">{question.text}</p>
          <div className="flex justify-end gap-2 px-4 pb-4 phone:px-5">
            <button type="button" data-testid="order-question-no" className="h-8 rounded-md bg-panel-raised px-3 text-sm text-ink hover:bg-panel-hover phone:flex-1" onClick={() => onAnswer(false)}>
              {question.ends ? 'Keep it' : 'Leave it'}
            </button>
            <button
              type="button"
              data-testid="order-question-yes"
              className={cn('h-8 rounded-md px-3 text-sm font-medium text-canvas hover:brightness-110 phone:flex-1', question.ends ? 'bg-down' : 'bg-ink')}
              onClick={() => onAnswer(true)}
            >
              {question.action}
            </button>
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}
