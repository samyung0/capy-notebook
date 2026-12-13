import type { LinkProps } from '@tanstack/react-router';
import { memo } from 'react';
import type { MaterialListItem } from '@/api/types';
import { CollectionCardFace } from '@/components/app/CollectionCardFace';
import { ItemCard, PickOverlay } from '@/components/app/ItemCard';
import type { ListView } from '@/components/app/ListToolbar';
import { CardActions } from '@/components/ui/CardActions';
import { Menu, type MenuItem } from '@/components/ui/Menu';
import { formatFileSize } from '@/features/files/fileUtils';
import { toastLostAccess } from '@/features/files/lostAccess';
import { getLocale, m } from '@/i18n';
import { cn } from '@/lib/cn';
import { coverPaint, shownCover } from '@/lib/coverArt';
import { materialIconName } from '@/lib/fileIcons';
import { cardCountLabel, questionCountLabel } from './countLabels';

/** A block in the Files page's list, mapped onto the shared ItemCard. The
 * page owns navigation, the action menu and every dialog. */

const RELATIVE_STEPS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 86_400_000],
  ['month', 30 * 86_400_000],
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
];

export function relativeTime(iso: string): string {
  const diff = new Date(iso).getTime() - Date.now();
  const format = new Intl.RelativeTimeFormat(getLocale(), { numeric: 'auto' });
  for (const [unit, ms] of RELATIVE_STEPS) {
    if (Math.abs(diff) >= ms) return format.format(Math.round(diff / ms), unit);
  }
  return format.format(-1, 'minute');
}

export function materialKindLabel(kind: MaterialListItem['kind']): string {
  switch (kind) {
    case 'quiz':
      return m.editor_quiz();
    case 'flashcards':
      return m.editor_flashcards();
    case 'mindmap':
      return m.generate_kind_mindmap();
    case 'diagram':
      return m.generate_kind_diagram();
    case 'note':
      return m.create_kind_note();
    case 'canvas':
      return m.workspace_section_canvas();
  }
}

/** The list's Details column: the count where the kind has one, then the
 * size, so a note's row is not empty. */
function materialListDetails(item: MaterialListItem): string {
  const size = formatFileSize(item.sizeBytes);
  const count = materialDetails(item);
  return count ? `${count} · ${size}` : size;
}

/** The per-kind detail line: question or card count, or nothing. */
export function materialDetails(item: MaterialListItem): string {
  if (item.kind === 'quiz') return questionCountLabel(item.questionCount ?? 0);
  if (item.kind === 'flashcards') return cardCountLabel(item.cardCount ?? 0);
  return '';
}

/** One block in the Files page's list, pickable there. Memoised: its menu
 * and link come from the page's stable `menuFor` and `linkFor`, so a pick
 * re-renders only the cards whose selection changed. */
export const MaterialCard = memo(function MaterialCard({
  item,
  view,
  menuFor,
  linkFor,
  pickKey,
  selected,
  workspaceIconSrc,
}: {
  item: MaterialListItem;
  view: ListView;
  menuFor: (item: MaterialListItem) => MenuItem[];
  linkFor: (item: MaterialListItem) => LinkProps;
  pickKey: string;
  selected: boolean;
  workspaceIconSrc?: string;
}) {
  if (view === 'grid' && (item.kind === 'quiz' || item.kind === 'flashcards')) {
    return (
      <div
        className={cn(
          'group/card @container relative self-start rounded-card transition-shadow hover:shadow-card',
          selected && 'ring-2 ring-action'
        )}
        data-item
        data-item-workspace={item.workspaceName || undefined}
      >
        <PickOverlay
          label={m.files_select_item({ name: item.title })}
          link={item.lostAccess ? undefined : linkFor(item)}
          onOpen={item.lostAccess ? toastLostAccess : undefined}
          pickKey={pickKey}
          selected={selected}
        />
        <MaterialCardFace actions item={item} kind={item.kind} />
        <CardActions className="top-2 right-2">
          <Menu items={menuFor(item)} />
        </CardActions>
      </div>
    );
  }
  const shown = shownCover(item.cover);
  return (
    <ItemCard
      actions={<Menu items={menuFor(item)} />}
      details={materialListDetails(item)}
      icon={materialIconName(item.kind)}
      link={item.lostAccess ? undefined : linkFor(item)}
      meta={relativeTime(item.createdAt)}
      onOpen={item.lostAccess ? toastLostAccess : undefined}
      pickKey={pickKey}
      selected={selected}
      thumbnail={{
        cover:
          shown && view === 'grid'
            ? coverPaint(item.id, item.title, shown)
            : undefined,
        pill: materialDetails(item) || undefined,
        preview: item.preview,
      }}
      title={item.title}
      view={view}
      workspace={item.workspaceName}
      workspaceIconSrc={workspaceIconSrc}
      workspaceLost={item.lostAccess}
    />
  );
});

export function MaterialCardFace({
  item,
  kind,
  actions,
}: {
  item: MaterialListItem;
  kind: 'quiz' | 'flashcards';
  actions?: boolean;
}) {
  const workspace =
    item.workspaceName ||
    (item.lostAccess ? m.files_workspace_unavailable() : undefined);
  return (
    <CollectionCardFace
      actions={actions}
      cover={item.cover}
      header={
        <span className="truncate">
          {workspace || relativeTime(item.createdAt)}
        </span>
      }
      id={item.id}
      kind={kind}
      line={materialKindLabel(kind) + ' · ' + materialDetails(item)}
      name={item.title}
      preview={item.preview}
    />
  );
}
