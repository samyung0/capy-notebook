import {
  type ComponentProps,
  lazy,
  type ReactNode,
  Suspense,
  useState,
} from 'react';
import type { CoverConfig, Material } from '@/api/types';
import { Button } from '@/components/ui/Button';
import { CoverArt, useCoverPaint } from '@/components/ui/CoverArt';
import { Spinner } from '@/components/ui/feedback';
import { Icon } from '@/components/ui/Icon';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';

/**
 * The quiet row above a note's, quiz's or set's title (Epo 2026-12-08, board
 * Note B): its Preview, Practice, toolbar and width buttons, muted until
 * hovered, the first label in line with the title.
 */
export function ItemActionRow({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn('-ml-2 flex flex-wrap items-center gap-0.5', className)}
      data-item-actions=""
    >
      {children}
    </div>
  );
}

/** One of the row's buttons: an icon and its word. */
export function ItemAction({
  busy,
  children,
  className,
  icon,
  ...props
}: Omit<ComponentProps<typeof Button>, 'size' | 'variant'> & {
  busy?: boolean;
  icon: ReactNode;
}) {
  return (
    <Button
      aria-busy={busy || undefined}
      className={cn(
        'h-7 gap-1.5 px-2 font-normal text-[0.8125rem] text-fg-muted hover:text-fg aria-pressed:text-fg',
        className
      )}
      size="sm"
      variant="ghost-hover"
      {...props}
    >
      {busy ? <Spinner className="size-4" /> : icon}
      {children}
    </Button>
  );
}

/**
 * A quiz's or set's cover as the wide strip at the top of its page (board
 * QuizBanner); `onChange` (its editors') shows Change banner on hover. A note
 * takes none yet: the database keeps covers to quizzes and sets.
 */
export function ItemBanner({
  className,
  cover,
  label,
  onChange,
  ownerId,
}: {
  className?: string;
  cover: CoverConfig;
  label: string;
  onChange?: () => void;
  ownerId: string;
}) {
  const paint = useCoverPaint(ownerId, label, cover);
  if (!paint) return null;
  return (
    <div
      className={cn(
        'group/banner relative h-40 shrink-0 overflow-hidden',
        className
      )}
      data-item-banner=""
    >
      <CoverArt className="absolute inset-0 size-full" paint={paint} />
      {onChange && (
        <Button
          className="absolute right-4 bottom-3 h-7 bg-surface/90 px-2.5 text-[0.8125rem] opacity-0 pointer-coarse:opacity-100 transition-opacity focus-visible:opacity-100 group-hover/banner:opacity-100"
          onClick={onChange}
          size="sm"
          variant="ghost-hover"
        >
          {m.item_banner_change()}
        </Button>
      )}
    </div>
  );
}

// The dialog and its cover picker load on the first press, off a note's paint.
const ItemDetailsDialog = lazy(() =>
  import('./ItemDetailsDialog').then((module) => ({
    default: module.ItemDetailsDialog,
  }))
);

/** Edit details, last in the row for whoever may edit the item: its name and
 * banner in a dialog (board EditDialog, Epo 2026-12-08). */
export function EditDetailsAction({ material }: { material: Material }) {
  const [open, setOpen] = useState(false);
  if (!material.capabilities.canEdit) return null;
  return (
    <>
      <ItemAction
        icon={<Icon name="pencil" size={16} />}
        onClick={() => setOpen(true)}
      >
        {m.item_details_edit()}
      </ItemAction>
      {open && (
        <Suspense fallback={null}>
          <ItemDetailsDialog
            material={material}
            onClose={() => setOpen(false)}
          />
        </Suspense>
      )}
    </>
  );
}
