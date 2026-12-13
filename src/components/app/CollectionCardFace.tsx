import { type ReactNode, useMemo } from 'react';
import type { CoverConfig, ExploreAuthor, ExploreItemKind } from '@/api/types';
import { Avatar } from '@/components/ui/Avatar';
import { CoverFill } from '@/components/ui/CoverArt';
import { Highlight } from '@/components/ui/Highlight';
import { cn } from '@/lib/cn';
import { coverPaint, shownCover } from '@/lib/coverArt';

/** Keep the artwork strongest at the right edge, clear of the title. */
function CollectionArt({
  kind,
}: {
  kind: Exclude<ExploreItemKind, 'workspace'>;
}) {
  return (
    <svg
      aria-hidden
      className="absolute inset-0 size-full [mask-image:linear-gradient(65deg,transparent_36%,black_83%)] dark:opacity-55"
      data-art={kind}
      preserveAspectRatio="xMaxYMid slice"
      viewBox="0 0 320 200"
    >
      {kind === 'bank' && (
        <g fill="var(--tint-info-fg)">
          {[0, 1, 2, 3, 4].map((i) => (
            <path
              d="M0 230V68a68 68 0 0 1 136 0v162z"
              key={i}
              opacity={0.15 + i * 0.037}
              transform={`translate(${132 + i * 26} ${84 - i * 25})`}
            />
          ))}
        </g>
      )}
      {kind === 'quiz' && (
        <g
          className="dark:fill-[#ffb586]"
          fill="#ef7847"
          transform="translate(275 92) rotate(-9)"
        >
          {Array.from({ length: 16 }, (_, i) => (
            <path
              d="M-4 20L-16 109Q-16 120 0 120T16 109L4 20Z"
              key={i}
              opacity={0.42 + 0.13 * Math.cos((i * Math.PI) / 8)}
              transform={`rotate(${22.5 * i})`}
            />
          ))}
        </g>
      )}
      {kind === 'flashcards' && (
        <g fill="var(--tint-success-fg)">
          {[-42, -21, 0, 21, 42].map((angle, i) => (
            <rect
              height="205"
              key={angle}
              opacity={0.17 + i * 0.028}
              rx="13"
              transform={`rotate(${angle} 274 184)`}
              width="109"
              x="220"
              y="22"
            />
          ))}
        </g>
      )}
    </svg>
  );
}

/**
 * A collection card without its link: 16:10 (3:2 on a phone's narrower card,
 * for the text), so a row of them is even. With a cover the cover fills it
 * under a fade, darker at the top and the foot, and the text is white; a
 * light style cover (paper, shelf) pales instead and keeps dark text. Covers
 * look the same in every theme. Without one the kind's tint, which follows
 * the theme, carries the default artwork, faded out under the title.
 * `match`, the search (lower-cased), is marked in a title on a tint.
 */
export function CollectionCardFace({
  cover,
  id,
  kind,
  name,
  line,
  author,
  header,
  match,
  actions,
}: {
  cover?: CoverConfig | null;
  id: string;
  kind: ExploreItemKind;
  name: string;
  line: ReactNode;
  author?: Pick<ExploreAuthor, 'name' | 'avatarUrl'>;
  header?: ReactNode;
  match?: string;
  actions?: boolean;
}) {
  const paint = useMemo(() => {
    const shown = shownCover(cover);
    return shown ? coverPaint(id, name, shown) : null;
  }, [cover, id, name]);
  return (
    <div
      className={cn(
        'relative isolate @min-[200px]:aspect-[16/10] aspect-[3/2] min-h-26 overflow-hidden rounded-card',
        !paint && 'bg-(--tint)',
        kind === 'workspace' && '[--tint:var(--color-tint-accent-1)]',
        kind === 'bank' && '[--tint:var(--color-tint-info)]',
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
        kind !== 'workspace' && <CollectionArt kind={kind} />
      )}
      {(author || header) && (
        <span
          className={cn(
            'absolute @min-[200px]:inset-x-3 @min-[320px]:inset-x-3.75 inset-x-2.25 @min-[200px]:top-2.5 @min-[320px]:top-3 top-2 z-2 flex items-center @min-[200px]:gap-1.75 @min-[320px]:gap-2 gap-1.5 whitespace-nowrap font-semibold @min-[200px]:text-[13px] @min-[320px]:text-[14px] text-xs',
            actions && 'pr-7'
          )}
        >
          {author ? (
            <>
              <Avatar
                aria-hidden
                className="@min-[320px]:size-6 size-5 @min-[320px]:text-[10px] text-[9px] [text-shadow:none]"
                name={author.name}
                src={author.avatarUrl}
              />
              <span className="min-w-0 truncate">{author.name}</span>
            </>
          ) : (
            header
          )}
        </span>
      )}
      <span className="absolute @min-[200px]:inset-x-3.25 @min-[320px]:inset-x-4 inset-x-2.25 @min-[200px]:bottom-2.75 @min-[320px]:bottom-3.5 bottom-2.25 z-2 block">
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
          {line}
        </span>
      </span>
    </div>
  );
}
