import { type ReactNode, useMemo } from 'react';
import type { CoverConfig, ExploreAuthor } from '@/api/types';
import { Avatar } from '@/components/ui/Avatar';
import { CoverFill } from '@/components/ui/CoverArt';
import { Highlight } from '@/components/ui/Highlight';
import { cn } from '@/lib/cn';
import { coverPaint, defaultCover, shownCover } from '@/lib/coverArt';

/** A single landscape face shared by Files, workspaces and Explore. */
export function CollectionCardFace({
  cover,
  id,
  name,
  line,
  author,
  header,
  match,
  actions,
}: {
  cover?: CoverConfig | null;
  id: string;
  name: string;
  line: ReactNode;
  author?: Pick<ExploreAuthor, 'name' | 'avatarUrl'>;
  header?: ReactNode;
  match?: string;
  actions?: boolean;
}) {
  const art = useMemo(() => shownCover(cover) ?? defaultCover(id), [cover, id]);
  const paint = useMemo(() => coverPaint(id, name, art), [id, name, art]);
  return (
    <div
      className={cn(
        'relative isolate @min-[200px]:aspect-[16/10] aspect-[3/2] min-h-26 w-full overflow-hidden rounded-card',
        paint.light
          ? art.style === 'flat'
            ? 'text-black'
            : 'text-[#1d1d1d]'
          : 'text-white',
        !paint.light && paint.shade && '[text-shadow:0_1px_3px_rgb(0_0_0/0.35)]'
      )}
      data-art={art.style === 'abstract' ? art.pattern : undefined}
    >
      <CoverFill paint={paint} />
      {art.style !== 'abstract' && art.style !== 'flat' && (
        <span
          aria-hidden
          className={cn(
            'absolute inset-0',
            paint.light
              ? 'bg-[linear-gradient(to_bottom,rgb(255_255_255/0.6)_0,transparent_30%,transparent_40%,rgb(255_255_255/0.72)_100%)]'
              : 'bg-[linear-gradient(to_bottom,rgb(0_0_0/0.42)_0,transparent_30%,transparent_40%,rgb(0_0_0/0.5)_64%,rgb(0_0_0/0.8)_100%)]'
          )}
        />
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
          {match && paint.light ? (
            <Highlight mark needle={match} text={name} />
          ) : (
            name
          )}
        </span>
        <span
          className={cn(
            '@min-[200px]:mt-0.75 @min-[320px]:mt-1 mt-0.5 block truncate @min-[200px]:text-[12.5px] @min-[320px]:text-[13.5px] text-[11.5px]',
            art.style === 'abstract' && 'opacity-80'
          )}
        >
          {line}
        </span>
      </span>
    </div>
  );
}
