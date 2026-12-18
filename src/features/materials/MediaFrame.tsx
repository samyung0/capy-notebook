import {
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from 'react';
import { BlockToolbar } from '@/components/ui/BlockToolbar';
import { cn } from '@/lib/cn';

const MIN_WIDTH_PERCENT = 20;
// A film's seek bar, slide buttons and speed menu fit in one row at this width.
const MIN_FILM_PX = 288;
/** Tallest an image gets; Mermaid caps its SVG at the same height. */
const MAX_HEIGHT = 'min(70vh, 48rem)';

interface Drag {
  direction: 1 | -1;
  moved: boolean;
  parentWidth: number;
  startWidth: number;
  startX: number;
}

/**
 * Box around an image or embed. Shows `toolbar` in the top-right corner on
 * hover or once pressed (a tap on a touch screen, `useActiveOnPress`), with
 * `onOpen` a double-click preview, and with `onWidthChange` side handles that
 * resize it symmetrically and report the width as a percentage of the block.
 */
export function MediaFrame({
  aspectRatio,
  children,
  fill = false,
  onOpen,
  onWidthChange,
  shield = false,
  toolbar,
  interactive = false,
  width,
}: {
  /** Width over height. Narrows the frame so tall media stops at `MAX_HEIGHT`. */
  aspectRatio?: number;
  children: ReactNode;
  /** Take the full block width when no width is stored (embeds). */
  fill?: boolean;
  /** Double-clicking the media itself (not the toolbar or handles) opens a preview. */
  onOpen?: () => void;
  onWidthChange?: (width: string) => void;
  /** Its content takes every tap (an iframe): see `MediaShield`. */
  shield?: boolean;
  toolbar?: ReactNode;
  /** Keep a film's interactive scene and its own controls clear. */
  interactive?: boolean;
  width?: string | number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [dragWidth, setDragWidth] = useState<string>();
  useActiveOnPress(ref);

  const widthAt = (clientX: number) => {
    const { direction, parentWidth, startWidth, startX } = drag.current!;
    // Both edges move, so the width changes by twice the pointer travel.
    const percent =
      ((startWidth + 2 * direction * (clientX - startX)) / parentWidth) * 100;
    const min = interactive
      ? Math.max(
          MIN_WIDTH_PERCENT,
          Math.ceil((MIN_FILM_PX * 100) / parentWidth)
        )
      : MIN_WIDTH_PERCENT;
    return `${Math.min(100, Math.max(min, Math.round(percent)))}%`;
  };

  const handle = (side: 'left' | 'right') => (
    <span
      aria-hidden
      className={cn(
        'absolute top-1/2 z-10 h-12 w-1.5 -translate-y-1/2 cursor-ew-resize touch-none rounded-full border border-black/35 bg-white/95 opacity-0 shadow-sm transition-opacity group-hover/media:opacity-100 group-data-active/media:opacity-100',
        // The bar stays thin; this widens what the pointer can grab.
        "before:absolute before:-inset-x-3 before:-inset-y-4 before:content-['']",
        side === 'left' ? 'left-2' : 'right-2',
        interactive && (side === 'left' ? '-left-1.5' : '-right-1.5'),
        dragWidth &&
          'border-solid-accent-1 opacity-100 ring-3 ring-solid-accent-1/35'
      )}
      data-media-resize-handle={side}
      onPointerCancel={() => {
        drag.current = null;
        setDragWidth(undefined);
      }}
      onPointerDown={(event) => {
        const frame = ref.current;
        if (!frame?.parentElement) return;
        event.preventDefault();
        event.stopPropagation();
        // Capture keeps the drag alive over an embedded iframe.
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          direction: side === 'left' ? -1 : 1,
          moved: false,
          parentWidth: frame.parentElement.clientWidth,
          startWidth: frame.offsetWidth,
          startX: event.clientX,
        };
      }}
      onPointerMove={(event) => {
        if (!drag.current) return;
        if (Math.abs(event.clientX - drag.current.startX) > 2)
          drag.current.moved = true;
        if (drag.current.moved) setDragWidth(widthAt(event.clientX));
      }}
      onPointerUp={(event) => {
        if (!drag.current) return;
        const next = drag.current.moved ? widthAt(event.clientX) : undefined;
        drag.current = null;
        setDragWidth(undefined);
        if (next && next !== width) onWidthChange?.(next);
      }}
    />
  );

  const current = dragWidth ?? width;
  return (
    <div
      className={cn(
        'group/media relative mx-auto max-w-[min(100%,var(--container-3xl))]',
        current === undefined && (fill ? 'w-full' : 'w-fit'),
        dragWidth &&
          'rounded-card outline-2 outline-solid-accent-1 outline-offset-2'
      )}
      ref={ref}
      style={{
        maxWidth: aspectRatio
          ? `min(100%, var(--container-3xl), calc(${MAX_HEIGHT} * ${aspectRatio}))`
          : undefined,
        minWidth: interactive ? `min(100%, ${MIN_FILM_PX}px)` : undefined,
        width: current,
      }}
    >
      {onOpen ? (
        <div data-media-preview onDoubleClick={onOpen}>
          {children}
        </div>
      ) : (
        children
      )}
      {shield && <MediaShield />}
      {toolbar && (
        <MediaHoverToolbar
          className={cn(
            'absolute z-10',
            interactive ? 'right-0 bottom-full' : 'top-2 right-2'
          )}
        >
          {toolbar}
        </MediaHoverToolbar>
      )}
      {onWidthChange && handle('left')}
      {onWidthChange && handle('right')}
    </div>
  );
}

/** An audio clip's box: its toolbar floats over the top-right corner, above
 * the player rather than over it, which would hide the player's own volume
 * and menu buttons, or beside it, which would narrow it. */
export function AudioFrame({
  children,
  shield = false,
  toolbar,
}: {
  children: ReactNode;
  /** The browser's player takes every tap: see `MediaShield`. */
  shield?: boolean;
  toolbar?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useActiveOnPress(ref);
  return (
    <div className="group/media relative" ref={ref}>
      {children}
      {shield && <MediaShield />}
      {toolbar && (
        <MediaHoverToolbar className="absolute right-0 bottom-full z-10 mb-1">
          {toolbar}
        </MediaHoverToolbar>
      )}
    </div>
  );
}

/** A clear cover over content that takes every tap, an iframe or the
 * browser's audio player, so the page never hears it: on a touch screen it
 * takes the first tap, which shows the toolbar, and lifts until a press
 * outside, as AFFiNE covers an iframe until its block is selected. A mouse
 * shows the toolbar on hover, so it covers nothing there. */
function MediaShield() {
  return (
    <div
      aria-hidden
      className="absolute inset-0 z-1 pointer-coarse:block hidden group-data-active/media:hidden"
    />
  );
}

/** A media block's toolbar, shown while its `group/media` is hovered or
 * pressed (`data-active`), or one of its buttons is focused or open. Hidden,
 * it takes no taps, so the first tap on a touch screen reaches the block. */
export function MediaHoverToolbar({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <BlockToolbar
      className={cn(
        'pointer-events-none opacity-0 transition-opacity',
        'group-hover/media:pointer-events-auto group-hover/media:opacity-100',
        'group-data-active/media:pointer-events-auto group-data-active/media:opacity-100',
        'has-data-[state=open]:pointer-events-auto has-data-[state=open]:opacity-100',
        'has-focus-visible:pointer-events-auto has-focus-visible:opacity-100',
        className
      )}
    >
      {children}
    </BlockToolbar>
  );
}

/** Marks `ref`'s element `data-active` from a press inside it until the next
 * press outside it: where nothing hovers (a touch screen), a tap on a media
 * block shows its toolbar, as Notion's and AFFiNE's do (Epo 2026-12-06). The
 * attribute is set on the element directly, so a press renders nothing. */
export function useActiveOnPress(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const outside = (event: PointerEvent) => {
      if (element.contains(event.target as Node)) return;
      delete element.dataset.active;
      document.removeEventListener('pointerdown', outside, true);
    };
    const press = () => {
      if (element.dataset.active !== undefined) return;
      element.dataset.active = '';
      document.addEventListener('pointerdown', outside, true);
    };
    element.addEventListener('pointerdown', press);
    return () => {
      element.removeEventListener('pointerdown', press);
      document.removeEventListener('pointerdown', outside, true);
    };
  }, [ref]);
}
