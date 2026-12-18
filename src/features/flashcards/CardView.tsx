import { type ReactNode, type Ref, useContext, useState } from 'react';
import { Card } from '@/components/ui/Card';
import { Icon } from '@/components/ui/Icon';
import type { FlashcardContent } from '@/features/materials/blocks';
import {
  AssetUrlContext,
  OpenModelButton,
  RemovedMedia,
  useResolvedAsset,
} from '@/features/materials/MediaAssetView';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { modelAsset } from '@/lib/modelPicture';
import { CardFilm } from './CardFilm';
import { type CardVisual, faceVisual, isFilm } from './content';

/** The card's flip or edit, around a face that may hold a film's play button.
 * Buttons cannot nest, so with one (`nested`) the face is a group that takes
 * clicks outside its buttons, and a hidden button keeps the keyboard's flip.
 * The text and the visual still scroll together. */
export function FaceAction({
  children,
  className,
  disabled,
  label,
  nested,
  onClick,
}: {
  children: ReactNode;
  className: string;
  disabled?: boolean;
  label?: string;
  nested: boolean;
  onClick?: () => void;
}) {
  const props = { 'aria-label': label, disabled, onClick };
  if (!nested)
    return (
      <button {...props} className={className} type="button">
        {children}
      </button>
    );
  return (
    <div
      className={cn(
        className,
        'cursor-pointer has-[>.sr-only:focus-visible]:ring-2 has-[>.sr-only:focus-visible]:ring-action has-[>.sr-only:focus-visible]:ring-inset'
      )}
      onClick={({ currentTarget, target }) => {
        // A click inside its dialogs (portals) bubbles here too: not the face.
        const element = target as Element;
        if (
          !disabled &&
          currentTarget.contains(element) &&
          !element.closest('button')
        )
          onClick?.();
      }}
      role="group"
    >
      <button {...props} className="sr-only" type="button" />
      {children}
    </div>
  );
}

/** Whether a card shows a film's play button on either face. */
export const holdsFilm = (card: Pick<FlashcardContent, 'film' | 'backFilm'>) =>
  !!(card.film || card.backFilm);

/** A face's picture or film still, sized by `className` alike. */
function CardVisualView({
  className,
  visual,
}: {
  className: string;
  visual: CardVisual;
}) {
  return isFilm(visual) ? (
    <CardFilm className={className} fileId={visual.fileId} />
  ) : (
    <CardImage assetId={visual.assetId} className={className} />
  );
}

/** The front as the grid, previews and study show it: the text, centred,
 * its picture or film under it. A grid tile's visual takes over half the
 * tile. */
export function CardFront({
  card,
  className,
  size = 'tile',
}: {
  card: Pick<FlashcardContent, 'front' | 'image' | 'film'>;
  className?: string;
  size?: 'tile' | 'compact';
}) {
  const visual = faceVisual(card, 'front');
  return (
    <div
      className={cn(
        'flex w-full min-w-0 flex-col items-center justify-center text-center',
        size === 'tile' ? 'gap-2' : 'gap-3',
        className
      )}
    >
      {card.front.trim() && (
        <p className="t-card-title max-w-full whitespace-pre-line break-words">
          {card.front}
        </p>
      )}
      {visual && (
        <CardVisualView
          className={cn(
            'w-full shrink-0',
            size === 'tile' ? 'max-h-[58%]' : 'max-h-36'
          )}
          visual={visual}
        />
      )}
    </div>
  );
}

/** A card's image is a private asset of its set, loaded like a quiz image:
 * from the page's override (a local pick, a signed-out share route) or a
 * signed link resolved per render. */
export function CardImage({
  assetId,
  className,
}: {
  assetId: string;
  className?: string;
}) {
  const src = useContext(AssetUrlContext)?.(assetId);
  return src ? (
    <img
      alt=""
      className={cn('max-w-full object-contain', className)}
      src={src}
    />
  ) : (
    <ResolvedCardImage assetId={assetId} className={className} />
  );
}

function ResolvedCardImage({
  assetId,
  className,
}: {
  assetId: string;
  className?: string;
}) {
  const [asset, , onImageError] = useResolvedAsset(assetId);
  if (asset.status === 'error' && asset.kind === 'removed')
    return (
      <RemovedMedia
        className={cn(
          'min-h-0 gap-2 overflow-hidden px-3 py-2 text-xs',
          className
        )}
      />
    );
  return asset.status === 'ready' ? (
    <img
      alt=""
      className={cn('max-w-full object-contain', className)}
      onError={onImageError}
      src={asset.url}
    />
  ) : (
    <span aria-hidden className={cn('block aspect-video', className)} />
  );
}

/** The back keeps its line breaks. */
export function CardBack({ card }: { card: Pick<FlashcardContent, 'back'> }) {
  return (
    <p className="whitespace-pre-line break-words text-center leading-relaxed">
      {card.back}
    </p>
  );
}

/** A turned card: the front's text as a centred header pinned to the top, so
 * a long front never moves the answer, which is centred in the rest with the
 * back's picture or film under it. The front's visual stays on the front. A
 * tile caps the front's and back's heights, each scrolling without a
 * scrollbar, edges fading. */
export function CardBackFace({
  card,
  className,
  size,
}: {
  card: Pick<FlashcardContent, 'back' | 'front' | 'backImage' | 'backFilm'>;
  className?: string;
  size: 'compact' | 'tile';
}) {
  const visual = faceVisual(card, 'back');
  return (
    <div className={cn('flex min-h-0 flex-col', className)}>
      <div
        className={cn(
          'shrink-0 border-divider border-b text-center font-content-strong text-fg-secondary',
          size === 'compact' && 'px-5 pt-3.5 pb-2.5 text-sm',
          size === 'tile' &&
            'scroll-fade-y max-h-22 overflow-y-auto px-4.5 pt-4 pb-3 text-sm [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
        )}
      >
        {/* A visual-only front says so where its visual is left out. */}
        {card.front.trim() ? (
          <p className="whitespace-pre-line break-words">{card.front}</p>
        ) : (
          <p className="font-content-body text-fg-muted">
            {m.flashcards_no_text()}
          </p>
        )}
      </div>
      <div
        className={cn(
          // Safe centring: a long answer starts at its first line and scrolls.
          'items-center-safe flex min-h-0 flex-1 justify-center overflow-auto',
          size === 'compact' && 'p-5',
          size === 'tile' && (visual ? 'max-h-80' : 'max-h-52'),
          size === 'tile' &&
            'scroll-fade-y px-3 py-4 text-[15px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
        )}
      >
        {visual ? (
          <div className="justify-center-safe flex w-full min-w-0 flex-col items-center gap-3 self-stretch">
            {card.back.trim() && <CardBack card={card} />}
            <CardVisualView
              className="max-h-36 w-full shrink-0"
              visual={visual}
            />
          </div>
        ) : (
          <CardBack card={card} />
        )}
      </div>
    </div>
  );
}

/** A card in a grid, as the results, the edit grid and View list it: turned
 * (front header over the back) or, with `face="front"`, the front alone; its
 * number at the bottom left and `aside` (rating chips, the edit toolbar) at
 * the bottom right. `onOpen` makes it a button that lifts on hover. A change
 * of `face` (View's flip) fades the new face in as the study card does. */
export function CardTile({
  card,
  n,
  face,
  aside,
  label,
  onOpen,
  ref,
}: {
  card: Pick<
    FlashcardContent,
    'back' | 'backFilm' | 'backImage' | 'film' | 'front' | 'image'
  >;
  n: number;
  face: 'turned' | 'front';
  aside?: ReactNode;
  label?: string;
  onOpen?: () => void;
  ref?: Ref<HTMLLIElement>;
}) {
  // Face changes since mount: only a flip animates, never the first paint.
  const [shown, setShown] = useState({ face, n: 0 });
  if (shown.face !== face) setShown({ face, n: shown.n + 1 });
  // The shown face's picture, for its Open 3D.
  const picture = face === 'front' ? card.image : card.backImage;
  const body = (
    <div
      className={cn(
        'flex flex-1 flex-col',
        shown.n > 0 && 'motion-safe:motion-card-face-in'
      )}
      key={shown.n}
    >
      {face === 'front' ? (
        <CardFront
          card={card}
          className="scroll-fade-y justify-center-safe h-32 overflow-y-auto px-5 pt-5 [scrollbar-width:none] sm:h-43 [&::-webkit-scrollbar]:hidden"
        />
      ) : (
        <CardBackFace card={card} className="flex-1" size="tile" />
      )}
      <span className="flex h-9 shrink-0 items-center px-3.5 pb-3 font-content-strong text-[13px] text-fg-muted">
        {n}
      </span>
    </div>
  );
  return (
    <Card
      asChild
      border="solid"
      className="group/tile relative gap-0 overflow-hidden frosted:bg-(--frost-fill) p-0 sm:min-h-52"
      interactive={!!onOpen}
      radius="flashcard"
    >
      <li ref={ref}>
        {onOpen ? (
          <FaceAction
            className="flex w-full min-w-0 flex-1 flex-col rounded-flashcard focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-inset"
            label={label}
            nested={holdsFilm(card)}
            onClick={onOpen}
          >
            {body}
          </FaceAction>
        ) : (
          body
        )}
        <CardModel assetId={picture?.assetId} />
        {aside && (
          <div
            className={cn(
              'absolute right-3.5 flex min-h-6 items-center gap-1 whitespace-nowrap',
              modelAsset(picture?.assetId) ? 'bottom-13' : 'bottom-3'
            )}
          >
            {aside}
          </div>
        )}
      </li>
    </Card>
  );
}

/** Tiles in columns of 350px or more that share the width; one column on
 * phones. */
export function CardGrid({ children }: { children: ReactNode }) {
  return (
    <ol
      className="grid grid-cols-1 gap-2.5 sm:grid-cols-[repeat(auto-fill,minmax(350px,1fr))] sm:gap-3.5"
      data-content-surface="flashcards"
    >
      {children}
    </ol>
  );
}

/** A small card showing only its front, drawn as Quick review's cards are;
 * the account canvas dialog lists its cards this way and a click opens the
 * card's dialog (Epo 2026-10-25). A long front is cut at the padding; a
 * front without text shows the mark of its picture or film, else of the
 * back's. */
export function CompactCardTile({
  card,
  label,
  onOpen,
}: {
  card: Pick<
    FlashcardContent,
    'front' | 'image' | 'film' | 'backImage' | 'backFilm'
  >;
  label?: string;
  onOpen: () => void;
}) {
  const visual = faceVisual(card, 'front') ?? faceVisual(card, 'back');
  return (
    <li>
      <button
        aria-label={label}
        className="flex h-29.5 w-full flex-col rounded-tile border border-line bg-surface frosted:bg-(--frost-fill) p-3 text-left transition-[border-color] duration-(--motion-duration-quick) hover:border-line-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-inset"
        onClick={onOpen}
        type="button"
      >
        {card.front.trim() ? (
          <span className="min-h-0 flex-1 overflow-hidden whitespace-pre-line break-words font-content-heading text-sm">
            {card.front}
          </span>
        ) : (
          visual && (
            <Icon
              className="text-fg-muted"
              name={isFilm(visual) ? 'film' : 'image'}
            />
          )
        )}
      </button>
    </li>
  );
}

/** The compact grid's last tile: a dashed card of the same size and hover. */
export function CompactAddTile({
  label,
  onAdd,
}: {
  label: string;
  onAdd: () => void;
}) {
  return (
    <li>
      <button
        className="flex h-29.5 w-full flex-col items-center justify-center gap-2 rounded-tile border border-line border-dashed text-fg-muted transition-[border-color] duration-(--motion-duration-quick) hover:border-line-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-inset"
        onClick={onAdd}
        type="button"
      >
        <Icon name="plus" size={24} />
        <span className="t-meta">{label}</span>
      </button>
    </li>
  );
}

/** As many compact tiles of 144px (160px past phones) as fit, sharing the
 * width. A note is at least two columns wide, so a tile stays under about
 * one and a half times its minimum. A fixed maximum would set the column
 * count instead: auto-fill counts columns by the larger size. */
export function CompactCardGrid({ children }: { children: ReactNode }) {
  return (
    <ol
      className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2.5 sm:grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] sm:gap-3"
      data-content-surface="flashcards"
    >
      {children}
    </ol>
  );
}

/** A sibling of the flip or edit button so the two actions stay independent. */
export function CardModel({ assetId }: { assetId?: string }) {
  return assetId && modelAsset(assetId) ? (
    <ResolvedCardModel assetId={assetId} />
  ) : null;
}
function ResolvedCardModel({ assetId }: { assetId: string }) {
  const [asset] = useResolvedAsset(assetId);
  return asset.status === 'ready' ? (
    <OpenModelButton assetId={assetId} compact still={asset.url} />
  ) : null;
}
