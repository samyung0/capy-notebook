import { Icon } from '@/components/ui/Icon';
import { cn } from '@/lib/cn';

// Apart from QuestionView so a page that draws only the marker (a to-do's
// start dialog) leaves the question renderer and its charts out (2026-12-03).

/** How an answer box reads: chosen while answering, then right, wrong or the
 * correct answer the learner missed once checked. */
export type RowState = 'selected' | 'right' | 'wrong' | 'missed';

/** A choice's marker: a radio, or a box for Multiple answer. Checked, it is
 * the correct answer, in green. A quiz colours it by `state`: a pick in
 * purple, checked right green or wrong red, a correct one not picked ringed
 * green (Epo 2026-11-19, A). */
export function ChoiceMarker({
  checked,
  className,
  multiple,
  state,
}: {
  checked: boolean;
  className?: string;
  multiple: boolean;
  state?: RowState;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        // A pixel up, to sit level with its row's text (Epo 2026-11-15).
        'relative -top-px grid size-4.5 shrink-0 place-items-center border-2 border-line-strong text-surface',
        multiple ? 'rounded-[4px]' : 'rounded-full',
        checked &&
          (state === 'selected'
            ? 'border-solid-accent-1 bg-solid-accent-1'
            : state === 'wrong'
              ? 'border-tint-error-fg bg-tint-error-fg'
              : 'border-tint-success-fg bg-tint-success-fg'),
        checked && !multiple && 'shadow-[inset_0_0_0_3px_var(--color-surface)]',
        !checked && state === 'missed' && 'border-tint-success-fg',
        className
      )}
    >
      {checked && multiple && (
        <Icon
          name={state === 'wrong' ? 'x' : 'check'}
          size={12}
          strokeWidth={3}
        />
      )}
    </span>
  );
}
