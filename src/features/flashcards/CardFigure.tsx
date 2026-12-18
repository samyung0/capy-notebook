import { lazy, memo, type ReactNode, Suspense, useRef, useState } from 'react';
import { SimpleDialog } from '@/components/ui/Dialog';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { useNear } from '@/lib/useNear';
import { cardFigure } from './content';

const Figure = lazy(() => import('./FigureDrawing'));

// Keep the flip/edit action and preview as separate native buttons. Delegate
// clicks on the face so the text and figure can still scroll together.
export function FaceAction({
  children,
  className,
  disabled,
  label,
  onClick,
  withFigure,
}: {
  children: ReactNode;
  className: string;
  disabled?: boolean;
  label?: string;
  onClick?: () => void;
  withFigure: boolean;
}) {
  const props = { 'aria-label': label, disabled, onClick };
  if (!withFigure)
    return (
      <button {...props} className={className} type="button">
        {children}
      </button>
    );
  return (
    <div
      className={cn(
        className,
        'cursor-pointer has-[>.sr-only:focus-visible]:ring-2 has-[>.sr-only:focus-visible]:ring-action has-[>.sr-only:focus-visible]:ring-inset'
      )}
      onClick={({ currentTarget, target }) => {
        if (
          !disabled &&
          target instanceof Element &&
          currentTarget.contains(target) &&
          !target.closest('button')
        )
          onClick?.();
      }}
      role="group"
    >
      <button {...props} className="sr-only" type="button" />
      {children}
    </div>
  );
}

export const CardFigure = memo(function CardFigure({
  value,
  size = 'tile',
}: {
  size?: 'tile' | 'compact' | 'note';
  value: Record<string, unknown>;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const near = useNear(ref, '200px');
  const [open, setOpen] = useState(false);
  const block = cardFigure(value);
  if (!block) return null;
  const title = {
    chart: m.editor_chart,
    graph: m.editor_graph,
    plot: m.editor_plot,
  }[block.type]();
  return (
    <>
      <button
        aria-haspopup="dialog"
        aria-label={m.flashcards_expand({ figure: title })}
        className={cn(
          'relative flex min-h-32 w-full min-w-0 cursor-zoom-in items-center justify-center rounded-tile text-fg transition-colors hover:bg-surface-hover-bg focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-inset',
          size === 'note' && 'h-[min(70cqw,19rem)]',
          size === 'tile' && 'h-56',
          size === 'compact' && 'h-72 flex-auto'
        )}
        onClick={() => setOpen(true)}
        ref={ref}
        type="button"
      >
        {near && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center [&_canvas]:h-full [&_canvas]:w-full [&_canvas]:object-contain">
            <Suspense fallback={null}>
              <Figure block={block} />
            </Suspense>
          </div>
        )}
      </button>
      {open && (
        <SimpleDialog
          onClose={() => setOpen(false)}
          open
          title={title}
          width={880}
        >
          <div className="[&_canvas]:mx-auto [&_figure]:max-w-full">
            <Suspense fallback={null}>
              <Figure block={block} expanded />
            </Suspense>
          </div>
        </SimpleDialog>
      )}
    </>
  );
});
