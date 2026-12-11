import { Link, linkOptions } from '@tanstack/react-router';
import {
  type ComponentProps,
  type CSSProperties,
  memo,
  type ReactNode,
  useMemo,
} from 'react';
import type {
  CoverConfig,
  ExploreAuthor,
  ExploreItem,
  ExploreItemKind,
  MaterialPreview,
} from '@/api/types';
import { Avatar } from '@/components/ui/Avatar';
import { CoverFill } from '@/components/ui/CoverArt';
import { Skeleton } from '@/components/ui/feedback';
import { Highlight } from '@/components/ui/Highlight';
import { Icon } from '@/components/ui/Icon';
import { QuestionPreview } from '@/features/itemBanks/BankQuestionItems';
import { bankName, questionCount } from '@/features/itemBanks/bankText';
import { cardCountLabel } from '@/features/materials/countLabels';
import type { LearnerQuestion, Question } from '@/features/questions/types';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { coverPaint, shownCover } from '@/lib/coverArt';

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

/** A layer laid out at `width` design pixels (the mock's 267px card, or
 * wider for a picture the mock zoomed out) and scaled to the card, so a
 * phone's 173px card draws the same picture smaller. */
function Stage({ width, children }: { width: number; children: ReactNode }) {
  return (
    <div
      aria-hidden
      className="@container pointer-events-none absolute inset-0"
      style={{ '--stage': `${width}px` } as CSSProperties}
    >
      <div className="absolute top-0 left-0 w-(--stage) origin-top-left [transform:scale(tan(atan2(100cqw,var(--stage))))]">
        {children}
      </div>
    </div>
  );
}

const LETTERS = 'ABCD';

/** A quiz's first question on a page, its first two choices under it (the
 * mock's, drawn at 86%). */
function QuizLook({ preview }: { preview?: MaterialPreview }) {
  const first = preview?.kind === 'quiz' ? preview.first : undefined;
  return (
    <Stage width={310}>
      <div className="absolute top-[43px] right-[16px] left-[16px] h-[200px] overflow-hidden rounded-[7px] bg-surface px-3.5 py-3.25 shadow-[0_0_0_1px_rgb(0_0_0/0.05),0_3px_10px_rgb(0_0_0/0.1)] dark:shadow-[0_0_0_1px_rgb(255_255_255/0.06),0_3px_10px_rgb(0_0_0/0.45)]">
        {first && (
          <>
            <p className="flex gap-1.5 font-bold text-[13px] text-fg leading-[1.35]">
              <span className="text-tint-accent-1-fg">1</span>
              <span className="line-clamp-2">
                {first.type === 'gaps'
                  ? first.stem.replaceAll('\u0001', '____')
                  : first.stem}
              </span>
            </p>
            {first.type === 'mcq' &&
              (first.options ?? []).slice(0, 2).map((option, i) => (
                <p
                  className="mt-1.75 flex h-6.5 items-center gap-2 whitespace-nowrap rounded-[7px] border border-line px-2.25 text-[12.5px] text-fg"
                  key={i}
                >
                  <span className="font-bold text-[11px] text-fg-muted">
                    {LETTERS[i]}
                  </span>
                  <span className="truncate">{option}</span>
                </p>
              ))}
          </>
        )}
      </div>
    </Stage>
  );
}

/** A flashcard set's first card, one more tilted behind it. */
function CardsLook({ preview }: { preview?: MaterialPreview }) {
  const set = preview?.kind === 'flashcards' ? preview : undefined;
  const front = set?.first?.front ?? '';
  return (
    <Stage width={267}>
      {(set?.cardCount ?? 0) >= 2 && (
        <div className="absolute top-[40px] left-[72px] h-[62px] w-[104px] rotate-6 rounded-[9px] bg-surface opacity-75 shadow-[0_2px_10px_rgb(0_0_0/0.16)]" />
      )}
      <div className="absolute top-[34px] left-[82px] flex h-[62px] w-[104px] flex-col items-center justify-center gap-1 overflow-hidden rounded-[9px] bg-surface px-2 text-center text-fg shadow-[0_2px_10px_rgb(0_0_0/0.16)]">
        {set?.first?.hasImage && (
          <Icon className="size-5 shrink-0 text-fg-muted" name="image" />
        )}
        {front && (
          <span
            className={cn(
              'line-clamp-2 break-words',
              front.length > 12 || set?.first?.hasImage
                ? 'font-semibold text-[11px] leading-tight'
                : 'font-bold text-[22px] leading-none'
            )}
          >
            {front}
          </span>
        )}
      </div>
    </Stage>
  );
}

/** The picture on the kind's tint while there is no cover. */
function DefaultLook({ face }: { face: ExploreFace }) {
  switch (face.kind) {
    case 'bank':
      // QuestionPreview's 400px page laid out at 420px: the mock's pages at a
      // 267px card, stacked from under the author line.
      return (
        <QuestionPreview
          className="absolute inset-x-0 top-5.5 bottom-0 aspect-auto rounded-none bg-transparent [--frame:420px]"
          question={face.question}
          stacked
        />
      );
    case 'quiz':
      return <QuizLook preview={face.preview} />;
    case 'flashcards':
      return <CardsLook preview={face.preview} />;
    default:
      return null;
  }
}

/**
 * An Explore card without its link: 16:10 (3:2 on a phone's narrower card,
 * for the text), so a row of them is even. With a cover the cover fills it
 * under a fade, darker at the top and the foot, and the text is white; a
 * light style cover (paper, shelf) pales instead and keeps dark text. Covers
 * look the same in every theme. Without one the kind's tint, which follows
 * the theme, carries the default picture, faded out under the title.
 * `match`, the search (lower-cased), is marked in a title on a tint.
 */
export function ExploreCardFace({
  face,
  match,
}: {
  face: ExploreFace;
  match?: string;
}) {
  const { cover, id, kind, name } = face;
  const paint = useMemo(() => {
    const shown = shownCover(cover);
    return shown ? coverPaint(id, name, shown) : null;
  }, [cover, id, name]);
  return (
    <div
      className={cn(
        'relative isolate @min-[200px]:aspect-[16/10] aspect-[3/2] overflow-hidden rounded-card transition-[translate,box-shadow] duration-200 group-hover/explore:-translate-y-0.5 group-hover/explore:shadow-card',
        !paint && 'bg-(--tint)',
        kind === 'workspace' && '[--tint:var(--color-tint-accent-1)]',
        kind === 'bank' && '[--tint:var(--color-tint-info)]',
        // No peach tint token: Catppuccin's peach over the card colour, as
        // the flashcard previews tint their back cards.
        kind === 'quiz' &&
          '[--tint:color-mix(in_srgb,var(--ctp-peach)_14%,var(--surface-card-bg))]',
        kind === 'flashcards' && '[--tint:var(--color-tint-success)]',
        paint
          ? paint.light
            ? 'text-[#1d1d1d]'
            : 'text-white [text-shadow:0_1px_3px_rgb(0_0_0/0.35)]'
          : 'text-fg'
      )}
    >
      {paint ? (
        <>
          <CoverFill paint={paint} />
          <span
            aria-hidden
            className={cn(
              'absolute inset-0',
              paint.light
                ? 'bg-[linear-gradient(to_bottom,rgb(255_255_255/0.6)_0,transparent_30%,transparent_40%,rgb(255_255_255/0.72)_100%)]'
                : 'bg-[linear-gradient(to_bottom,rgb(0_0_0/0.42)_0,transparent_30%,transparent_40%,rgb(0_0_0/0.5)_64%,rgb(0_0_0/0.8)_100%)]'
            )}
          />
        </>
      ) : (
        <DefaultLook face={face} />
      )}
      <span className="absolute @min-[200px]:inset-x-3 @min-[320px]:inset-x-3.75 inset-x-2.25 @min-[200px]:top-2.5 @min-[320px]:top-3 top-2 z-2 flex items-center @min-[200px]:gap-1.75 @min-[320px]:gap-2 gap-1.5 whitespace-nowrap font-semibold @min-[200px]:text-[13px] @min-[320px]:text-[14px] text-xs">
        <ExploreAuthorLine
          author={face.author}
          className="@min-[320px]:size-5.5 @min-[320px]:text-[10px]"
        />
      </span>
      {/* On a tint the picture fades into it behind the text (the mock's
          28px fade; 18px on a phone, 38px on a card from 320px). */}
      <span
        className={cn(
          'absolute @min-[200px]:inset-x-3.25 @min-[320px]:inset-x-4 inset-x-2.25 @min-[200px]:bottom-2.75 @min-[320px]:bottom-3.5 bottom-2.25 z-2 block',
          !paint &&
            'before:absolute @min-[200px]:before:-inset-x-3.25 @min-[320px]:before:-inset-x-4 before:-inset-x-2.25 @min-[200px]:before:-top-7.5 @min-[320px]:before:-top-10 before:-top-5 @min-[200px]:before:-bottom-2.75 @min-[320px]:before:-bottom-3.5 before:-bottom-2.25 before:-z-1 @min-[200px]:before:bg-[linear-gradient(to_bottom,transparent,var(--tint)_28px)] @min-[320px]:before:bg-[linear-gradient(to_bottom,transparent,var(--tint)_38px)] before:bg-[linear-gradient(to_bottom,transparent,var(--tint)_18px)]'
        )}
      >
        <span className="line-clamp-2 break-words font-bold @min-[200px]:text-[15.5px] @min-[320px]:text-[17.5px] text-[13.5px] @min-[200px]:leading-[1.25] leading-[1.22]">
          {match && !paint ? (
            <Highlight mark needle={match} text={name} />
          ) : (
            name
          )}
        </span>
        <span
          className={cn(
            '@min-[200px]:mt-0.75 @min-[320px]:mt-1 mt-0.5 block truncate @min-[200px]:text-[12.5px] @min-[320px]:text-[13.5px] text-[11.5px]',
            !paint && 'text-fg-secondary'
          )}
        >
          {face.line}
        </span>
      </span>
    </div>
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
      className="group/explore @container block rounded-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2"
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
