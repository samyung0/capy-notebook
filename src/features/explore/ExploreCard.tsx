import { Link, linkOptions } from '@tanstack/react-router';
import { type ComponentProps, memo, useMemo } from 'react';
import type {
  CoverConfig,
  ExploreAuthor,
  ExploreItem,
  ExploreItemKind,
  MaterialPreview,
} from '@/api/types';
import { CollectionCardFace } from '@/components/app/CollectionCardFace';
import { Avatar } from '@/components/ui/Avatar';
import { Skeleton } from '@/components/ui/feedback';
import { QuestionPreview } from '@/features/itemBanks/BankQuestionItems';
import { bankName, questionCount } from '@/features/itemBanks/bankText';
import { cardCountLabel } from '@/features/materials/countLabels';
import type { LearnerQuestion, Question } from '@/features/questions/types';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';

/* Explore's cards (Epo 2026-12-05, "Cards and banners" direction 1 round 2):
   one landscape block per item, the author at the top left and the title
   with "Quiz · 20 questions" at the foot. A cover fills the block alone;
   without one the kind's tint carries its default picture (a bank's pages,
   a quiz's first question, a set's first card; a workspace none). No icons,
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
  if (kind === 'workspace')
    return count === 1
      ? m.explore_one_file()
      : m.explore_files({ count: String(count) });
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
export const kindLine = (kind: ExploreItemKind, count?: string) =>
  count ? `${kindLabel(kind)} · ${count}` : kindLabel(kind);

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
  author: Pick<ExploreAuthor, 'avatarUrl' | 'name'>;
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

/** What a card draws; the cover picker draws one with its draft cover. */
export interface ExploreFace {
  author: Pick<ExploreAuthor, 'avatarUrl' | 'name'>;
  cover?: CoverConfig;
  /** Seeds the cover's art, as the item's other cards do. */
  id: string;
  kind: ExploreItemKind;
  /** The foot line (kindLine). */
  line: string;
  name: string;
  /** A quiz's or set's default picture: its stored preview. */
  preview?: MaterialPreview;
  /** A bank's default picture: its newest question. */
  question?: Question | LearnerQuestion;
}

export const exploreFace = (item: ExploreItem): ExploreFace => ({
  author: item.author,
  cover: item.cover,
  id: item.id,
  kind: item.kind,
  line: kindLine(item.kind, holds(item)),
  name: exploreName(item),
  preview: item.preview,
  question: item.question,
});

export function ExploreCardFace({
  face,
  match,
}: {
  face: ExploreFace;
  match?: string;
}) {
  return (
    <CollectionCardFace
      {...face}
      bankPreview={
        face.kind === 'bank' && (
          <QuestionPreview
            className="absolute inset-x-0 top-5.5 bottom-0 aspect-auto rounded-none bg-transparent [--frame:420px]"
            question={face.question}
            stacked
          />
        )
      }
      header={
        <ExploreAuthorLine
          author={face.author}
          className="@min-[320px]:size-5.5 @min-[320px]:text-[10px]"
        />
      }
      match={match}
    />
  );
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
    </Link>
  );
});

/** Explore's grid, by its own width: one column under 280px, two up to
 * 620px (a phone), then cards of at least 280px, so a 1440px screen holds
 * three 364px cards a row, larger than the other lists' (Epo 2026-12-06:
 * "make them a bit bigger"). */
export function ExploreGrid({ className, ...rest }: ComponentProps<'div'>) {
  return (
    <div className="@container/items w-full">
      <div
        className={cn(
          'grid w-full @min-[280px]/items:grid-cols-2 @min-[620px]/items:grid-cols-[repeat(auto-fill,minmax(280px,1fr))] grid-cols-1 @min-[440px]/items:gap-5 gap-3',
          className
        )}
        {...rest}
      />
    </div>
  );
}

/** Loading cards of the real ones' shape, so the grid does not shift. */
export function ExploreSkeletonGrid({ count }: { count: number }) {
  return (
    <ExploreGrid aria-label={m.a11y_loading()} role="status">
      {Array.from({ length: count }, (_, i) => (
        <div className="@container" key={i}>
          <Skeleton className="@min-[200px]:aspect-[16/10] aspect-[3/2] rounded-card" />
        </div>
      ))}
    </ExploreGrid>
  );
}
