import {
  type ReactNode,
  Suspense,
  useContext,
  useEffect,
  useState,
} from 'react';
import { IconButton } from '@/components/ui/IconButton';
import {
  boardFromAsset,
  pictureFromAsset,
} from '@/features/blocksuite/boardAsset';
import { holdAsset } from '@/features/materials/assetLoader';
import {
  boardCode,
  DrawingBoardScreen,
  useCodeFailed,
} from '@/features/materials/blockCode';
import { CannotShow } from '@/features/materials/CannotShow';
import {
  AssetUrlContext,
  useResolvedAsset,
} from '@/features/materials/MediaAssetView';
import { CanvasPicture } from '@/features/questions/QuestionView';
import type { CanvasBlock } from '@/features/questions/types';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import type { PinnedQuestion } from './DrawingBoardScreen';
import type { PictureState } from './drawingBoards';

/** A board kept as a quiz's `board` editor asset (a drawn canvas, a drawn
 * sample answer), base64, once fetched: `board` is null while it loads or
 * when there is none, and `failed` says its fetch failed (asked again on the
 * next mount). A shared page names where its assets load from
 * (`AssetUrlContext`), the signed-in resolve being refused there. Fetched in
 * the browser only. */
export function useBoardAsset(id: string | undefined) {
  const assetUrl = useContext(AssetUrlContext);
  const url = id ? assetUrl?.(id) : undefined;
  const [held, setHeld] = useState<{
    board: string | null;
    id: string;
    url?: string;
  } | null>(null);
  if (held && (held.id !== id || held.url !== url)) setHeld(null);
  useEffect(() => {
    if (!id) return;
    let live = true;
    const fail = () => {
      if (live) setHeld({ board: null, id, url });
      live = false;
    };
    // Hold before loading so the loader retains the checked file for this
    // view. A gone notification wins even if conversion is still running.
    const release = url ? undefined : holdAsset(id, undefined, fail);
    boardFromAsset(id, url).then(
      (board) => {
        if (live) setHeld({ board, id, url });
      },
      () => {
        fail();
        release?.();
      }
    );
    return () => {
      live = false;
      release?.();
    };
  }, [id, url]);
  const here = held?.id === id && held?.url === url ? held : null;
  return { board: here?.board ?? null, failed: here?.board === null };
}

/** `value` as it was once `open` and `ready`, kept until it closes, else
 * null: a board open full screen keeps the boards it opened from while the
 * block under it changes (a co-editor's Done), so it is not closed or
 * reloaded, and its own Done, the later one, wins (Epo 2026-11-23). */
export function useHeldWhileOpen<T>(open: boolean, ready: boolean, value: T) {
  const [held, setHeld] = useState<{ value: T } | null>(null);
  if (open && ready && !held) setHeld({ value });
  if (!open && held) setHeld(null);
  return open ? held : null;
}

/** A drawn canvas's board asset; none for an empty canvas. */
export const canvasBoard = (block: CanvasBlock) =>
  'board' in block ? block.board : undefined;

/** The pictures on a drawn canvas's board (P8): each id on the board to its
 * image asset; none for an empty canvas or one without pictures. */
export const canvasPictures = (block: CanvasBlock | undefined) =>
  block && 'board' in block ? block.pictures : undefined;

/** Where the pictures on a canvas's board load from (Epo 2026-12-10, P8):
 * each id `pictures` names, as its image asset, through a shared page's asset
 * route where the page names one; null for any other id. A board copied from
 * the canvas (an answer, a drawn sample) holds them under the same ids. */
export function useCanvasPictures(
  pictures: Record<string, string> | undefined
) {
  const assetUrl = useContext(AssetUrlContext);
  return async (id: string) => {
    const asset = pictures?.[id];
    return asset ? pictureFromAsset(asset, assetUrl?.(asset)) : null;
  };
}

/** A stored picture, an editor asset (a drawn canvas's or a drawn sample's
 * `image`), for an image: resolved as an image block's, or through a shared
 * page's asset route. None for an empty canvas. */
export function useAssetPicture(image: string | undefined): PictureState {
  const [asset, , onError] = useResolvedAsset(image, !!image);
  return {
    failed: asset.status === 'error' && asset.kind !== 'missing',
    onError,
    src: asset.status === 'ready' ? asset.url : undefined,
  };
}

/** A drawn canvas's stored picture: none for an empty canvas. */
export const useCanvasPicture = (block: CanvasBlock | undefined) =>
  useAssetPicture(block && 'board' in block ? block.image : undefined);

/**
 * A canvas as a quiz shows it (Epo 2026-11-23, E1, S1): its area, 16:10 as
 * the board's is, at the column's width. Drawn (`drawn`), it is its stored
 * picture (`picture`), exactly the area on white, never the board drawn live
 * (Epo 2026-12-10, "dont load the whole canvas board code just for a
 * thumbnail"); empty, the board's dots with `placeholder`. `children` sit
 * over it: its buttons.
 */
export function CanvasFrame({
  children,
  drawn,
  label,
  picture,
  placeholder,
}: {
  children?: ReactNode;
  drawn: boolean;
  /** What the drawn canvas is, for screen readers. */
  label: string;
  picture?: PictureState;
  placeholder?: string;
}) {
  return (
    <div
      className={cn(
        'relative aspect-[8/5] w-full overflow-hidden border border-line',
        drawn ? 'bg-white' : 'canvas-dots bg-surface'
      )}
    >
      {drawn &&
        picture &&
        (picture.failed ? (
          <p className="t-meta absolute inset-0 grid place-items-center text-fg-muted">
            {m.drawing_answer_unreadable()}
          </p>
        ) : (
          picture.src && (
            <img
              alt={label}
              className="block size-full"
              onError={picture.onError}
              src={picture.src}
            />
          )
        ))}
      {!drawn && placeholder && (
        <span className="absolute inset-0 grid place-items-center text-fg-muted">
          {placeholder}
        </span>
      )}
      {children}
    </div>
  );
}

/**
 * A canvas a student only looks at (S3): any part's but the Canvas part's
 * own, which is answered on. Drawn, it is its picture with Open canvas at its
 * top right, the whole board, fetched then, read only to pan and zoom; empty,
 * it shows nothing. A board that could not be fetched says it cannot be
 * shown.
 */
export function CanvasView({
  block,
  pinned,
}: {
  block: CanvasBlock;
  pinned: PinnedQuestion;
}) {
  const id = canvasBoard(block);
  const picture = useCanvasPicture(block);
  const loadPicture = useCanvasPictures(canvasPictures(block));
  const [open, setOpen] = useState(false);
  const { board, failed: lost } = useBoardAsset(open ? id : undefined);
  const failed = useCodeFailed(boardCode);
  if (!id) return null;
  return (
    <CanvasFrame drawn label={m.question_ui_canvas()} picture={picture}>
      {lost ? (
        <CannotShow className="absolute top-2 right-2 rounded-input bg-surface px-2 py-1" />
      ) : (
        !failed && (
          <IconButton
            className="absolute top-2 right-2"
            icon="maximize"
            label={m.question_canvas_open()}
            onClick={() => setOpen(true)}
            size="sm"
            tooltip
            variant="outline"
          />
        )
      )}
      {open && board && !failed && (
        <Suspense fallback={null}>
          <DrawingBoardScreen
            onClose={() => setOpen(false)}
            pictures={{ load: loadPicture }}
            pinned={pinned}
            readOnly
            saved={board}
          />
        </Suspense>
      )}
    </CanvasFrame>
  );
}

/** A canvas as the quiz editor's closed card and its stray places show it:
 * drawn, its stored picture (exactly its area) at the open card's width, so
 * no board is fetched or drawn for it; empty, with "Start drawing". */
export function CanvasPreview({ block }: { block: CanvasBlock }) {
  return 'board' in block ? (
    <CanvasPicture className="max-w-full" image={block.image} />
  ) : (
    <CanvasFrame
      drawn={false}
      label={m.question_ui_canvas()}
      placeholder={m.question_canvas_start_drawing()}
    />
  );
}
