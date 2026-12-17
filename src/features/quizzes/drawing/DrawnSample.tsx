import { Suspense, useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { fromBase64 } from '@/features/blocksuite/base64';
import { beginBoardUpload } from '@/features/blocksuite/boardAsset';
import type { BoardJson } from '@/features/blocksuite/boardJson';
import {
  boardCode,
  DrawingBoardScreen,
  useCodeFailed,
} from '@/features/materials/blockCode';
import { CannotShow } from '@/features/materials/CannotShow';
import type { DrawnSample } from '@/features/questions/types';
import { m } from '@/i18n';
import { useBoardAhead } from './boardPrefetch';
import {
  useAssetPicture,
  useBoardAsset,
  useCanvasPictures,
  useHeldWhileOpen,
} from './CanvasFrame';
import type { PinnedQuestion } from './DrawingBoardScreen';
import type { PictureState } from './drawingBoards';
import {
  type DrawingValue,
  heldDrawingPictures,
  missingDrawingPictures,
} from './drawingValue';

/** Stores a drawn board, a sample answer's or a canvas's, as the quiz's or
 * bank question's own assets and returns them. A canvas's (`kept`, the
 * pictures its block held as the board opened) brings the pictures on its
 * board too (Epo 2026-12-10, P8): one `kept` names keeps its asset, an object
 * never overwritten, even when its file could not be read (shown as
 * missing); any other goes up as a new image. A sample answer's board holds
 * only its canvas's, which stay the canvas's. */
export type UploadDrawnSample = (
  value: DrawingValue,
  canvas?: { kept: Record<string, string> | undefined }
) => Promise<DrawnSample & { pictures?: Record<string, string> }>;

/** Where a drawn board's parts are stored, each answering its asset id: the
 * board as board JSON, an image file as an image. */
export interface DrawnStore {
  board: (board: BoardJson) => Promise<{ assetId: string }>;
  image: (file: File) => Promise<{ assetId: string }>;
}

/** A drawn board's store (a sample answer, Q3; a canvas, Epo 2026-11-23):
 * the board as a `board` asset holding its board JSON (Epo 2026-12-12),
 * beside its image as an ordinary image, and a canvas's pictures as images. */
export function drawnUpload(put: DrawnStore): UploadDrawnSample {
  return async (value, canvas) => {
    const saved = beginBoardUpload();
    const picture = await (await fetch(value.image)).blob();
    // The converter brings yjs, which the app's first load leaves out.
    const { boardToJson } = await import('@/features/blocksuite/boardJson');
    const json = boardToJson(fromBase64(value.board));
    const [stored, shown, pictures] = await Promise.all([
      put.board(json),
      put.image(new File([picture], 'sample-answer', { type: picture.type })),
      canvas && canvasPictureUploads(value, canvas.kept, put),
    ]);
    saved(stored.assetId, json, value.board);
    return {
      board: stored.assetId,
      image: shown.assetId,
      ...(pictures && { pictures }),
    };
  };
}

/** The pictures on a canvas's board as its block names them: each id on the
 * board to its image asset, `kept`'s where it names one, else a new upload;
 * a missing one keeps the asset `kept` names for it (Epo 2026-12-10). None
 * when the board holds none. */
async function canvasPictureUploads(
  value: DrawingValue,
  kept: Record<string, string> | undefined,
  put: DrawnStore
) {
  const held = heldDrawingPictures(value);
  const stored = await Promise.all(
    held.map(async ({ file, id }) => {
      const asset = kept?.[id];
      if (asset) return [id, asset] as const;
      const named =
        file instanceof File
          ? file
          : new File([file], 'picture', { type: file.type });
      return [id, (await put.image(named)).assetId] as const;
    })
  );
  const missing = missingDrawingPictures(value).flatMap((id) => {
    const asset = kept?.[id];
    return asset ? [[id, asset] as const] : [];
  });
  const pictures = [...stored, ...missing];
  return pictures.length ? Object.fromEntries(pictures) : undefined;
}

/** A quiz's drawn boards, the quiz's own assets. Their module holds the
 * upload code, which learners never load. */
export function quizSampleUpload(quizId: string): UploadDrawnSample {
  const assets = () => import('@/api/editorAssets');
  return drawnUpload({
    board: async (board) => (await assets()).storeMaterialBoard(quizId, board),
    image: async (file) =>
      (await assets()).uploadEditorAsset(quizId, file, 'image'),
  });
}

/** An item bank question's drawn boards (Epo 2026-12-08), uploaded through
 * its bank; the question's Save makes them its own. */
export function bankSampleUpload(bankId: string): UploadDrawnSample {
  const assets = () => import('@/api/editorAssets');
  return drawnUpload({
    board: async (board) =>
      (await assets()).storeBankQuestionBoard(bankId, board),
    image: async (file) =>
      (await assets()).uploadBankQuestionAsset(bankId, file),
  });
}

/**
 * A canvas part's optional drawn sample answer in the quiz editor, in its own
 * Sample answer section (Epo 2026-11-15): the drawing and Edit sample answer,
 * or Draw sample answer while there is none. Either opens the full board for
 * the author with the question pinned (A3); Done stores it, and Done on an
 * emptied board removes it. A new sample starts as a copy of the part's canvas
 * as it is then (`question`, its board asset), the canvas's parts held as on a
 * student's board, with no sync after (Epo 2026-11-23); the pictures on it are
 * the canvas's (`questionPictures`), loaded from its assets, and a sample
 * takes none of its own. Open, the board keeps
 * the boards it opened from while a co-editor's Done changes the sample or the
 * canvas, so its own Done, the later one, wins. The board's open state may be
 * held outside, where a menu opens it directly. If the board's code, or a
 * board it opens from, could not load, the button is "This block cannot be
 * shown" and the field closes.
 */
export function DrawnSampleField({
  defaultOpen = false,
  onChange,
  onOpenChange,
  open: openProp,
  pinned,
  question,
  questionPictures,
  sample,
  upload,
}: {
  defaultOpen?: boolean;
  onChange: (sample: DrawnSample | undefined) => void;
  onOpenChange?: (open: boolean) => void;
  open?: boolean;
  pinned: PinnedQuestion;
  /** The part's drawn canvas's board asset; none for an empty canvas. */
  question: string | undefined;
  /** The pictures on that canvas's board (P8), which a sample copied from
   * it holds under the same ids. */
  questionPictures?: Record<string, string>;
  sample: DrawnSample | undefined;
  upload: UploadDrawnSample;
}) {
  const [openState, setOpenState] = useState(defaultOpen);
  const open = openProp ?? openState;
  const setOpen = (next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  };
  const picture = useAssetPicture(sample?.image);
  const { board, failed: sampleLost } = useBoardAsset(sample?.board);
  const { board: canvas, failed: canvasLost } = useBoardAsset(question);
  // Either board, the sample's or the canvas it starts from, is here first.
  const here = (!sample || !!board) && (!question || !!canvas);
  const live = {
    pictures: questionPictures,
    question: canvas ?? undefined,
    saved: board ?? undefined,
  };
  const opened = useHeldWhileOpen(open, here, live);
  // Mounted ahead once its boards are here; open, as it opened.
  const ahead = useBoardAhead(here);
  const boards = opened?.value ?? live;
  const loadPicture = useCanvasPictures(boards.pictures);
  const codeFailed = useCodeFailed(boardCode);
  const failed = codeFailed || ((sampleLost || canvasLost) && !opened);
  // A board that could not load closes, telling whoever holds the open state.
  useEffect(() => {
    if (failed && open) setOpen(false);
  }, [failed, open]);
  const button = failed ? (
    <CannotShow />
  ) : (
    <Button
      disabled={!here}
      iconLeft="pencil"
      onClick={() => setOpen(true)}
      variant="outline"
    >
      {sample ? m.drawing_sample_edit() : m.drawing_sample_draw()}
    </Button>
  );
  return (
    <>
      {sample ? (
        <div className="flex flex-col items-start gap-2">
          {!picture.failed && <SamplePicture picture={picture} />}
          {button}
        </div>
      ) : (
        <div>{button}</div>
      )}
      {(opened || (ahead && here)) && !failed && (
        <Suspense fallback={null}>
          <DrawingBoardScreen
            hidden={!open}
            onClose={() => setOpen(false)}
            onDone={() => setOpen(false)}
            pictures={{ load: loadPicture }}
            pinned={{
              ...pinned,
              title: `${m.question_ui_sample_answer_heading()} · ${pinned.short || pinned.title}`,
            }}
            question={boards.question}
            sample
            saved={boards.saved}
            store={async (value) => {
              if (!value) {
                onChange(undefined);
                return null;
              }
              const stored = await upload(value);
              onChange(stored);
              return null;
            }}
          />
        </Suspense>
      )}
    </>
  );
}

/** A drawn sample answer's stored picture (Epo 2026-12-10, never its board
 * drawn live), its area at most 480 × 300 and starting at its column's edge
 * (Epo 2026-11-13), its box held while it loads. */
function SamplePicture({ picture }: { picture: PictureState }) {
  return (
    <img
      alt={m.question_ui_sample_answer_heading()}
      className="aspect-[8/5] h-auto w-[480px] max-w-full bg-white"
      height={300}
      onError={picture.onError}
      src={picture.src}
      width={480}
    />
  );
}

/** A checked canvas part's sample answer, its picture (R1), or "This block
 * cannot be shown" when its picture could not be fetched. */
export function DrawnSampleView({ sample }: { sample: DrawnSample }) {
  const picture = useAssetPicture(sample.image);
  if (picture.failed) return <CannotShow />;
  return <SamplePicture picture={picture} />;
}
