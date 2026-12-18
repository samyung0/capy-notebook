import { Link, linkOptions } from '@tanstack/react-router';
import { memo, type ReactNode, useMemo } from 'react';
import type {
  CoverConfig,
  ExploreAuthor,
  ExploreItem,
  ExploreItemKind,
} from '@/api/types';
import { CollectionCardFace } from '@/components/app/CollectionCardFace';
import { CollectionGrid } from '@/components/app/CollectionGrid';
import { workspaceFileCount } from '@/components/app/WorkspaceCardFace';
import { Skeleton } from '@/components/ui/feedback';
import { bankName, questionCount } from '@/features/itemBanks/bankText';
import { cardCountLabel } from '@/features/materials/countLabels';
import { m } from '@/i18n';

/* Explore's cards (Epo 2026-12-05, "Cards and banners" direction 1 round 2):
   one landscape block per item, the author at the top left and the title
   with "Quiz · 20 questions" at the foot. A cover fills the block alone;
   without one the item ID chooses abstract artwork. No icons,
   no clone counts, no Clone. */

export const kindLabel = (kind: ExploreItemKind) =>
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

/** What a kind holds, by count: "32 files", "186 questions", "180 cards". */
export function countText(kind: ExploreItemKind, count: number) {
  if (kind === 'workspace') return workspaceFileCount(count);
  return kind === 'flashcards' ? cardCountLabel(count) : questionCount(count);
}

/** What it holds, when known. */
export function holds(item: ExploreItem): string | undefined {
  const count =
    item.kind === 'workspace'
      ? item.fileCount
      : item.kind === 'flashcards'
        ? item.cardCount
        : item.questionCount;
  return count === undefined ? undefined : countText(item.kind, count);
}

/** The card's foot line, "Quiz · 20 questions", or the kind alone. */
export function kindLine(kind: ExploreItemKind, count?: string) {
  if (!count) return kindLabel(kind);
  if (kind === 'bank') {
    return (
      <>
        <span className="@min-[200px]:hidden">
          {m.explore_kind_bank_short()}
        </span>
        <span className="@min-[200px]:inline hidden">{kindLabel(kind)}</span>
        {' · '}
        {count}
      </>
    );
  }
  return `${kindLabel(kind)} · ${count}`;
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

/** What a card draws; the cover picker draws one with its draft cover. */
export interface ExploreFace {
  author: Pick<ExploreAuthor, 'avatarUrl' | 'name'>;
  cover?: CoverConfig;
  /** Seeds the cover's art, as the item's other cards do. */
  id: string;
  kind: ExploreItemKind;
  /** The foot line (kindLine). */
  line: ReactNode;
  name: string;
}

export const exploreFace = (item: ExploreItem): ExploreFace => ({
  author: item.author,
  cover: item.cover,
  id: item.id,
  kind: item.kind,
  line: kindLine(item.kind, holds(item)),
  name: exploreName(item),
});

export function ExploreCardFace({
  face,
  match,
}: {
  face: ExploreFace;
  match?: string;
}) {
  return <CollectionCardFace {...face} match={match} />;
}

/** One item's card, opening it in the app. */
export const ExploreCard = memo(function ExploreCard({
  item,
  match,
}: {
  item: ExploreItem;
  match?: string;
}) {
  const face = useMemo(() => exploreFace(item), [item]);
  return (
    <Link
      {...exploreLink(item)}
      className="@container block rounded-card transition-[translate,box-shadow] duration-200 hover:-translate-y-0.5 hover:shadow-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2"
    >
      <ExploreCardFace face={face} match={match} />
      {item.description && (
        <p className="wrap-anywhere mt-2 line-clamp-2 px-0.5 text-fg-secondary text-sm">
          {item.description}
        </p>
      )}
      {!!item.tags?.length && (
        <p className="t-meta mt-1.5 truncate px-0.5 text-fg-muted">
          {item.tags.map((tag) => '#' + tag).join('  ')}
        </p>
      )}
    </Link>
  );
});

/** Loading cards of the real ones' shape, so the grid does not shift. */
export function ExploreSkeletonGrid({ count }: { count: number }) {
  return (
    <CollectionGrid aria-label={m.a11y_loading()} role="status">
      {Array.from({ length: count }, (_, i) => (
        <div className="@container" key={i}>
          <Skeleton className="@min-[200px]:aspect-[16/10] aspect-[3/2] min-h-26 w-full rounded-card" />
        </div>
      ))}
    </CollectionGrid>
  );
}
