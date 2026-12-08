import {
  type ComponentProps,
  lazy,
  type ReactNode,
  Suspense,
  useState,
} from 'react';
import type { CoverConfig, Material } from '@/api/types';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { CoverArt, useCoverPaint } from '@/components/ui/CoverArt';
import { Spinner } from '@/components/ui/feedback';
import { Icon } from '@/components/ui/Icon';
import { getLocale, m } from '@/i18n';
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

function DetailsDialog({
  material,
  onClose,
}: {
  material: Material;
  onClose: () => void;
}) {
  return (
    <Suspense fallback={null}>
      <ItemDetailsDialog material={material} onClose={onClose} />
    </Suspense>
  );
}

/** Edit details, last in the row for whoever may edit the item: its name,
 * banner and tags in a dialog (board EditDialog, Epo 2026-12-08). */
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
        <DetailsDialog material={material} onClose={() => setOpen(false)} />
      )}
    </>
  );
}

/**
 * Under a note's, quiz's or set's title (Epo 2026-12-08, boards NoteTags,
 * QuizTags, FlashTags): "Last edited by … on Dec 8, 2026", then its tags.
 * Whoever may edit gets Add tag, which opens Edit details; a reader sees the
 * tags alone, and no row when there are none.
 */
export function MaterialMeta({
  className,
  material,
}: {
  className?: string;
  material: Material;
}) {
  const [open, setOpen] = useState(false);
  const tags = material.tags ?? [];
  const { canEdit } = material.capabilities;
  const date = new Intl.DateTimeFormat(getLocale(), {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(material.updatedAt));
  return (
    <div className={cn('flex flex-col gap-2.5', className)}>
      <p className="t-meta text-fg-muted">
        {material.lastEditedBy
          ? m.item_last_edited_by({ date, name: material.lastEditedBy })
          : m.item_last_edited({ date })}
      </p>
      {(tags.length > 0 || canEdit) && (
        <ul
          aria-label={m.common_tags()}
          className="flex flex-wrap items-center gap-1.5"
        >
          {tags.map((tag) => (
            <li key={tag.id || tag.value}>
              {/* Grey on the page's own white, as board NoteTags draws them. */}
              <Badge className="bg-fg/6 font-medium" size="md">
                # {tag.value}
              </Badge>
            </li>
          ))}
          {canEdit && (
            <li>
              {/* Alone, it lines up with the edited line above. */}
              <button
                className={cn(
                  't-meta flex h-6.5 items-center gap-1 rounded-full px-2 text-fg-muted outline-none hover:bg-fg/6 hover:text-fg focus-visible:ring-2 focus-visible:ring-action',
                  tags.length === 0 && '-ml-2'
                )}
                onClick={() => setOpen(true)}
                type="button"
              >
                <Icon name="plus" size={14} />
                {m.item_add_tag()}
              </button>
            </li>
          )}
        </ul>
      )}
      {open && (
        <DetailsDialog material={material} onClose={() => setOpen(false)} />
      )}
    </div>
  );
}
