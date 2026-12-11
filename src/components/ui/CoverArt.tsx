import { useMemo } from 'react';
import type { CoverConfig } from '@/api/types';
import { cn } from '@/lib/cn';
import { type CoverPaint, coverPaint } from '@/lib/coverArt';

/** Memoised art for a cover; the owner's id seeds it unless the cover has a seed. */
export const useCoverPaint = (
  ownerId: string,
  label: string,
  cover: CoverConfig
) => useMemo(() => coverPaint(ownerId, label, cover), [ownerId, label, cover]);

export const coverBackground = (paint: CoverPaint) => ({
  backgroundColor: paint.color,
  backgroundImage: paint.image,
  backgroundPosition: paint.right ? 'right center' : 'center',
  backgroundSize: paint.repeat ? 'auto' : 'cover',
});

/** A cover's fill: its art, or an image cover's image cropped around its
 * focal point over its colour. */
export function CoverFill({
  paint,
  className,
}: {
  paint: CoverPaint;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn('absolute inset-0 overflow-hidden', className)}
      style={coverBackground(paint)}
    >
      {paint.photo && (
        <img
          alt=""
          className="size-full object-cover"
          decoding="async"
          draggable={false}
          loading="lazy"
          src={paint.photo.src}
          style={{ objectPosition: paint.photo.position }}
        />
      )}
    </span>
  );
}

/**
 * A cover's art filling its positioned parent, with the bottom shade busy
 * art needs under a one-line label (`paint.shade`). Covers look the same in
 * every theme, so text over them follows `paint.light`, not tokens.
 */
export function CoverArt({
  paint,
  className,
}: {
  paint: CoverPaint;
  className?: string;
}) {
  return (
    <>
      <CoverFill className={className} paint={paint} />
      {paint.shade && (
        <span
          aria-hidden
          className="absolute inset-0 bg-linear-to-t from-black/50 to-80% to-transparent"
        />
      )}
    </>
  );
}
