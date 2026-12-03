import { Link, linkOptions } from '@tanstack/react-router';
import { memo, useMemo } from 'react';
import type { ExploreAuthor, ExploreItem, ExploreItemKind } from '@/api/types';
import { ItemCard } from '@/components/app/ItemCard';
import { ThumbnailPanel } from '@/components/app/ThumbnailPanel';
import { Avatar } from '@/components/ui/Avatar';
import { coverBackground } from '@/components/ui/CoverArt';
import { Icon, type IconName } from '@/components/ui/Icon';
import { QuestionPreview } from '@/features/itemBanks/BankQuestionItems';
import { bankName, questionCount } from '@/features/itemBanks/bankText';
import { cardCountLabel } from '@/features/materials/countLabels';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { coverPaint } from '@/lib/coverArt';
import { materialIconName } from '@/lib/fileIcons';

/* Explore's cards (Epo 2026-12-03, the Gallery mock): Files' borderless card
   with a two-line title, the kind and its count under it and the author
   last; a workspace is its cover instead. No clone counts and no Clone. */

const KIND_ICON: Record<ExploreItemKind, IconName> = {
  bank: 'archive',
  flashcards: 'flashcards',
  quiz: 'quiz',
  workspace: 'workspaces',
};

const kindLabel = (kind: ExploreItemKind) =>
  ({
    bank: m.explore_kind_bank,
    flashcards: m.explore_kind_flashcards,
    quiz: m.explore_kind_quiz,
    workspace: m.explore_kind_workspace,
  })[kind]();

/** The item's name; a default bank has none and is its author's. */
export const exploreName = (item: ExploreItem) =>
  item.kind === 'bank'
    ? bankName({
        isDefault: !!item.isDefault,
        name: item.name,
        owner: item.author,
      })
    : item.name;

/** What it holds ("32 files", "186 questions", "180 cards"), when known. */
export function holds(item: ExploreItem): string | undefined {
  const count =
    item.kind === 'workspace'
      ? item.fileCount
      : item.kind === 'flashcards'
        ? item.cardCount
        : item.questionCount;
  if (count === undefined) return;
  if (item.kind === 'workspace')
    return count === 1
      ? m.explore_one_file()
      : m.explore_files({ count: String(count) });
  return item.kind === 'flashcards'
    ? cardCountLabel(count)
    : questionCount(count);
}

/** Where a card opens its item in the app, as the account search's results. */
export function exploreLink(item: Pick<ExploreItem, 'id' | 'kind'>) {
  switch (item.kind) {
    case 'workspace':
      return linkOptions({
        params: { workspaceId: item.id },
        to: '/workspaces/$workspaceId',
      });
    case 'bank':
      return linkOptions({
        params: { bankId: item.id },
        to: '/question-banks/$bankId',
      });
    case 'quiz':
      return linkOptions({
        params: { materialId: item.id },
        to: '/materials/$materialId',
      });
    default:
      return linkOptions({
        params: { flashcardSetId: item.id },
        to: '/flashcards/$flashcardSetId',
      });
  }
}

/** The author's picture, or initials, and name. */
export function ExploreAuthorLine({
  author,
  className,
}: {
  author: ExploreAuthor;
  className?: string;
}) {
  return (
    <>
      <Avatar
        aria-hidden
        className={cn('size-5 text-[9px]', className)}
        name={author.name}
        src={author.avatarUrl}
      />
      <span className="min-w-0 truncate">{author.name}</span>
    </>
  );
}

/** A bank's, quiz's or flashcard set's card: a bank its newest question on a
 * stack of pages, the others the picture Files draws; on a phone-sized card
 * the count alone names what it holds, the icon its kind. */
const ItemExploreCard = memo(function ItemExploreCard({
  item,
  match,
}: {
  item: ExploreItem;
  match?: string;
}) {
  const count = holds(item);
  return (
    <ItemCard
      byline={
        <ExploreAuthorLine
          author={item.author}
          className="@max-[199px]:size-4.5"
        />
      }
      icon={
        <Icon
          className="size-4 shrink-0 text-fg-muted"
          name={KIND_ICON[item.kind]}
        />
      }
      iconOnMeta
      link={exploreLink(item)}
      meta={
        count ? (
          <>
            <span className="@max-[199px]:hidden">
              {kindLabel(item.kind)} ·{' '}
            </span>
            {count}
          </>
        ) : (
          kindLabel(item.kind)
        )
      }
      preview={
        item.kind === 'bank' ? (
          <QuestionPreview question={item.question} stacked />
        ) : (
          <ThumbnailPanel
            icon={materialIconName(
              item.kind === 'quiz' ? 'quiz' : 'flashcards'
            )}
            preview={item.preview}
          />
        )
      }
      title={exploreName(item)}
      titleMatch={match}
      twoLineTitle
      view="grid"
    />
  );
});

/**
 * A workspace's card, after NotebookLM's featured notebooks: the whole card
 * is its cover under a dark fade, the author at the top left, the title on
 * two lines and "Workspace · N files" at the foot in white. An unseen twin
 * of the cards beside it sets its height, so a row stays even (the mock's
 * hidden copy).
 */
const WorkspaceExploreCard = memo(function WorkspaceExploreCard({
  item,
}: {
  item: ExploreItem;
}) {
  const { cover, id, name } = item;
  const paint = useMemo(
    () => (cover ? coverPaint(id, name, cover) : null),
    [cover, id, name]
  );
  const count = holds(item);
  return (
    <div className="@container relative">
      <div aria-hidden className="invisible">
        <ItemCard
          byline=" "
          icon={<span className="size-4" />}
          iconOnMeta
          meta=" "
          preview={<div className="aspect-[16/11]" />}
          title=" "
          twoLineTitle
          view="grid"
        />
      </div>
      {/* Phones' cards have no frame, wider ones a 6px one: the cover takes
          the thumbnails' edges. Covers look the same in every theme, so text
          over one follows `paint.light` (white on dark art, near-black on
          paper and shelves); without a cover it takes the theme's. */}
      <Link
        {...exploreLink(item)}
        className={cn(
          'group/cover absolute inset-0 overflow-hidden rounded-card bg-page-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2 sm:inset-1.5',
          paint
            ? paint.light
              ? 'text-[#1d1d1f]'
              : 'text-white [text-shadow:0_1px_3px_rgb(0_0_0/0.35)]'
            : 'text-fg'
        )}
      >
        {paint && (
          <span
            aria-hidden
            className="absolute inset-0 transition-[filter] group-hover/cover:brightness-105"
            style={coverBackground(paint)}
          />
        )}
        {/* The mock's fade on dark art: darker at the top under the author,
            clear through the middle, darkest at the foot under the title. A
            light cover pales its foot instead. */}
        {paint && (
          <span
            aria-hidden
            className={cn(
              'absolute inset-0',
              paint.light
                ? 'bg-linear-to-t from-white/80 to-55% to-transparent'
                : 'bg-[linear-gradient(to_bottom,rgb(0_0_0/0.42)_0,transparent_30%,transparent_38%,rgb(0_0_0/0.5)_62%,rgb(0_0_0/0.78)_100%)]'
            )}
          />
        )}
        <span className="absolute @min-[200px]:inset-x-3 inset-x-2.5 @min-[200px]:top-2.75 top-2.25 flex items-center @min-[200px]:gap-1.75 gap-1.5 whitespace-nowrap font-semibold @min-[200px]:text-[13.5px] text-[12.5px]">
          <ExploreAuthorLine
            author={item.author}
            className="@min-[200px]:size-5.5 size-4.5 shadow-[0_0_0_1.5px_rgb(255_255_255/0.9)]"
          />
        </span>
        <span className="absolute @min-[200px]:inset-x-3.5 inset-x-2.75 @min-[200px]:bottom-3.25 bottom-2.5">
          <span className="line-clamp-2 break-words font-bold @min-[200px]:text-lg text-[15px] leading-tight">
            {name}
          </span>
          <span className="mt-1.25 flex items-center gap-1.5 whitespace-nowrap @min-[200px]:text-[13px] text-xs opacity-92">
            <Icon className="size-4 shrink-0" name="workspaces" />
            <span className="min-w-0 truncate">
              {count
                ? `${kindLabel('workspace')} · ${count}`
                : kindLabel('workspace')}
            </span>
          </span>
        </span>
      </Link>
    </div>
  );
});

/** One item's card; `match`, the search (lower-cased), is marked in a
 * title on white (a cover's white title stays as it is). */
export function ExploreCard({
  item,
  match,
}: {
  item: ExploreItem;
  match?: string;
}) {
  return item.kind === 'workspace' ? (
    <WorkspaceExploreCard item={item} />
  ) : (
    <ItemExploreCard item={item} match={match} />
  );
}
