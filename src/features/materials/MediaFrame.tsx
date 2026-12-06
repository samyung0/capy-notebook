import { type ReactNode, useRef, useState } from 'react';
import { BlockToolbar } from '@/components/ui/BlockToolbar';
import { cn } from '@/lib/cn';

const MIN_WIDTH_PERCENT = 20;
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
 * hover, with `onOpen` a double-click preview, and with `onWidthChange` side handles that resize it symmetrically
 * and report the width as a percentage of the block.
 */
export function MediaFrame({
  aspectRatio,
  children,
  fill = false,
  onOpen,
  onWidthChange,
  toolbar,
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
  toolbar?: ReactNode;
  width?: string | number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [dragWidth, setDragWidth] = useState<string>();

  const widthAt = (clientX: number) => {
    const { direction, parentWidth, startWidth, startX } = drag.current!;
    // Both edges move, so the width changes by twice the pointer travel.
    const percent =
      ((startWidth + 2 * direction * (clientX - startX)) / parentWidth) * 100;
    return `${Math.round(Math.min(100, Math.max(MIN_WIDTH_PERCENT, percent)))}%`;
  };

  const handle = (side: 'left' | 'right') => (
    <span
      aria-hidden
      className={cn(
        'absolute top-1/2 z-10 h-12 w-1.5 -translate-y-1/2 cursor-ew-resize touch-none rounded-full border border-black/35 bg-white/95 opacity-0 shadow-sm transition-opacity group-hover/media:opacity-100',
        // The bar stays thin; this widens what the pointer can grab.
        "before:absolute before:-inset-x-3 before:-inset-y-4 before:content-['']",
        side === 'left' ? 'left-2' : 'right-2',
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
      {toolbar && (
        <MediaHoverToolbar className="absolute top-2 right-2 z-10">
          {toolbar}
        </MediaHoverToolbar>
      )}
      {onWidthChange && handle('left')}
      {onWidthChange && handle('right')}
    </div>
  );
}

/** A media block's toolbar, shown while its `group/media` is hovered or one of
 * its buttons is focused or open, and always on touch screens. */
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
        'opacity-0 transition-opacity',
        'pointer-coarse:opacity-100 group-hover/media:opacity-100 has-data-[state=open]:opacity-100 has-focus-visible:opacity-100',
        className
      )}
    >
      {children}
    </BlockToolbar>
  );
}
