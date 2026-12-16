import {
  lazy,
  type ReactNode,
  Suspense,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/Button';
import { SimpleDialog } from '@/components/ui/Dialog';
import { Spinner } from '@/components/ui/feedback';
import { Icon } from '@/components/ui/Icon';
import { InDialog, OverDialog } from '@/components/ui/OverDialog';
import { userToast } from '@/components/ui/userToast';
import { mountDrawingBoard } from '@/features/blocksuite/drawingBoard';
import {
  isServerDrawn,
  PICTURE_BYTES_MAX,
  pictureAddRefusal,
  pictureBytesRefusal,
  picturesRefusal,
} from '@/features/blocksuite/serverDrawn';
import { useStatisticsEditor } from '@/features/blocksuite/useStatisticsEditor';
import { usePlaneEditor } from '@/features/questions/PlaneEditorHost';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { CopyError, errorCopy } from '@/lib/errors';
import { fitImageOffThread } from '@/lib/fitImageOffThread';
import {
  deleteLocalDrawingDraft,
  localDrawingDraft,
  localDrawingPictures,
  saveLocalDrawingDraft,
  syncLocalDrawingPictures,
} from '@/lib/localDb';
import { whenIdle } from './boardPrefetch';
import {
  DRAWING_BOARD_MAX,
  type DrawingPicture,
  type DrawingValue,
  holdDrawingPictures,
  holdOpenDrawing,
  releaseDrawingPictures,
} from './drawingValue';

const CopyCanvasDialog = lazy(() => import('./CopyCanvasDialog'));

type Board = ReturnType<typeof mountDrawingBoard>;

/** The question pinned over the board: its title, marks, first words (a
 * phone's folded line) and text. */
export type PinnedQuestion = {
  body: ReactNode;
  marks: string;
  /** The number and label alone ("1 (a)"), before a phone's folded line. */
  short: string;
  summary: string;
  title: string;
};

const DRAFT_DELAY_MS = 800;
const PHONE_WIDTH = 768;
/** The first fit's room, [top, right, bottom, left]: clear of the pinned
 * question (340px at 16px in) and Done, and of the toolbar when drawing. */
const fitPadding = (readOnly: boolean): [number, number, number, number] => {
  const bottom = readOnly ? 16 : 130;
  return window.innerWidth < PHONE_WIDTH
    ? [72, 12, readOnly ? 12 : 96, 12]
    : [72, 40, bottom, 372];
};

const readAsDataUrl = (file: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

/** A board's chrome is hidden while one of its cards (a plane, a chart) is open
 * full screen with its own Done. */
const UNDER_CARD =
  '[.answer-board:has(.capy-board[data-editor-open])_&]:hidden';

/** What Done asks when something lies outside the area its pictures show:
 * the teacher's canvas, or an answer (a student's, a drawn sample). */
const outsideCopy = {
  answer: {
    body: m.question_canvas_outside_body,
    keep: m.question_canvas_outside_keep,
    title: m.question_canvas_outside_title,
  },
  canvas: {
    body: m.question_canvas_area_outside_body,
    keep: m.question_canvas_area_outside_keep,
    title: m.question_canvas_area_outside_title,
  },
};

/**
 * A canvas's board, full screen (Epo 2026-11-03, boards B1, P2, P3): the
 * question pinned at the top left, folded to one line on a phone, and Done at the
 * top right. Taking an answer, the board is kept on this device as it changes
 * (`draft`) and Done hands back its document and marking image, or null for an
 * empty board; read only, Done is Close. A pasted picture is compressed at once,
 * kept with the draft, and handed back with Done (Epo 2026-11-09 and
 * 2026-11-10); `pictures` are the ones of the board it opens. `canvas` is the
 * teacher drawing a question's canvas (E3, Epo 2026-11-23): its area moves and
 * is the Canvas area, and it takes pictures under the answer board's rule (Epo
 * 2026-12-10, P8).
 */
export default function DrawingBoardScreen({
  answering = false,
  canvas = false,
  draft,
  hidden = false,
  sample = false,
  onClose,
  onDone,
  pictures,
  pinned,
  question,
  readOnly = false,
  saved,
  store,
}: {
  /** A student taking the question: its planes offer no measured sizes or
   * lengths (Epo 2026-12-05, L1). */
  answering?: boolean;
  /** The teacher's question canvas, not an answer. */
  canvas?: boolean;
  /** The device key a board being drawn is kept under, when the page has one. */
  draft?: string;
  /** Mounted ahead in idle time and out of sight, so Draw shows a board that
   * takes a stroke at once (fix 4, Epo 2026-11-07): no focus, no pointer, no
   * draft, no time-limit Done. */
  hidden?: boolean;
  /** A teacher's drawn sample answer: it takes no pictures of its own (Epo
   * 2026-11-10), and the server may draw it at publish, so Done checks it as a
   * question canvas (Epo 2026-12-11). */
  sample?: boolean;
  onClose: () => void;
  onDone?: (value: DrawingValue | null) => void;
  /** An assignment's Done stores the drawing before the board closes, or
   * forgets it when emptied (null); a refusal (too big, storage full, offline)
   * keeps it open with nothing lost. */
  store?: (value: DrawingValue | null) => Promise<string | null>;
  /** The opened board's pictures: the ones the page holds (a Done not sent
   * yet), where a stored drawing's are fetched from, and the ones it points
   * to instead of holding (`pointed`: its question canvas's, on a board
   * copied from it), which Done never sends (Epo 2026-12-10). */
  pictures?: {
    held?: DrawingPicture[];
    load?: (id: string) => Promise<Blob | null>;
    pointed?: readonly string[];
  };
  pinned: PinnedQuestion;
  /** A Canvas part's question board: without `saved` the board opens as a
   * copy of it, every part of it the question's, held as the teacher left it. */
  question?: string;
  readOnly?: boolean;
  saved?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const screenRef = useRef<HTMLDivElement>(null);
  const inDialog = useContext(InDialog);
  const { openPlane, planeEditor } = usePlaneEditor();
  const { openStatistics, statisticsEditor } = useStatisticsEditor();
  /** Names this board's pictures in the page's memory where no draft does. */
  const screen = useId();
  // The board mounts once; closing reads the latest handler.
  const close = useRef(onClose);
  close.current = onClose;
  // Read by the mount and the draft, which outlive a render.
  const hiddenNow = useRef(hidden);
  hiddenNow.current = hidden;
  const opened = useRef(pictures);
  opened.current = pictures;
  /** A mount waiting for idle time, or a hidden mount that failed: Draw runs it. */
  const mountNow = useRef<(() => void) | null>(null);
  /** Writes the device draft at once if a write is waiting. */
  const flushDraft = useRef<() => Promise<void>>(() => Promise.resolve());
  const phoneDone = useRef<HTMLButtonElement>(null);
  const wideDone = useRef<HTMLButtonElement>(null);
  const board = useRef<Board | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState<{ error: unknown } | null>(null);
  const [busy, setBusy] = useState(false);
  // Desktop shows the question until hidden; a phone folds it to one line.
  const [shown, setShown] = useState(true);
  const [unfolded, setUnfolded] = useState(false);
  const [copying, setCopying] = useState<Board | null>(null);
  // Done found something outside the area: it asks first.
  const [outside, setOutside] = useState(false);
  const copy = outsideCopy[canvas ? 'canvas' : 'answer'];

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = false;
    let cancelIdle: (() => void) | undefined;
    /** The pictures already on the device with this draft: each is written
     * once, not with every write of the board. */
    const onDevice = new Set<string>();
    /** Pictures being compressed, not on the board yet: several dropped at
     * once are counted before any lands. */
    let landing = 0;
    let landingBytes = 0;
    setFailed(null);
    setReady(false);
    const write = async () => {
      clearTimeout(timer);
      pending = false;
      const current = board.current;
      if (!(current && draft)) return;
      // The files the board holds; a stored drawing's not shown yet are still
      // fetched from it after a reload.
      const images = current.images();
      const added = images.flatMap(({ file, id }) =>
        file && !onDevice.has(id) ? [{ file, id }] : []
      );
      try {
        await saveLocalDrawingDraft({
          doc: current.snapshot(),
          key: draft,
          savedAt: new Date().toISOString(),
        });
        await syncLocalDrawingPictures(
          draft,
          added,
          images.map(({ id }) => id)
        );
        for (const { id } of added) onDevice.add(id);
      } catch {
        // A browser without IndexedDB keeps the board on the page only.
      }
    };
    // Out of sight it keeps nothing: what changes then (a note's height settling)
    // isn't the student's.
    const keep = () => {
      // Whatever was being added has landed, or been refused.
      landing = 0;
      landingBytes = 0;
      if (!draft || hiddenNow.current) return;
      pending = true;
      clearTimeout(timer);
      timer = setTimeout(write, DRAFT_DELAY_MS);
    };
    flushDraft.current = () => (pending ? write() : Promise.resolve());
    (async () => {
      // A board drawn and not sent with Done is picked up where it was left.
      const kept =
        draft && !readOnly
          ? await localDrawingDraft(draft).catch(() => undefined)
          : undefined;
      const keptPictures =
        draft && kept ? await localDrawingPictures(draft).catch(() => []) : [];
      for (const { id } of keptPictures) onDevice.add(id);
      if (cancelled) return;
      const mount = () => {
        mountNow.current = null;
        cancelIdle?.();
        try {
          board.current = mountDrawingBoard(element, {
            // Where to draw (W3, W4); a read-only board draws none. The
            // teacher's moves (E3).
            answerArea: canvas
              ? { label: m.question_canvas_area(), movable: true }
              : { label: m.drawing_answer_area() },
            answering,
            board: 'question',
            fitPadding: fitPadding(readOnly),
            images: {
              held: new Map(
                [...(opened.current?.held ?? []), ...keptPictures].map(
                  ({ file, id }) => [id, file]
                )
              ),
              load: async (id) => {
                const file = await opened.current?.load?.(id);
                return file ? { file } : null;
              },
              none: sample,
              onRefused: (error) =>
                userToast({
                  description: errorCopy(error, m.drawing_picture_refused()),
                  title: m.drawing_picture_refused(),
                  variant: 'error',
                }),
              // Compressed as it lands, under the answer board's cap, and
              // refused past the board's count (serverDrawn.ts).
              shrink: (file) => {
                const refusal = pictureAddRefusal(
                  (board.current?.pictureCount() ?? 0) + landing,
                  { canvas, sample }
                );
                if (refusal) throw new CopyError(refusal);
                landing += 1;
                return fitImageOffThread(file, PICTURE_BYTES_MAX)
                  .then((compressed) => {
                    const over = pictureBytesRefusal(
                      board.current?.images() ?? [],
                      landingBytes + compressed.size
                    );
                    if (over) throw new CopyError(over);
                    landingBytes += compressed.size;
                    return compressed;
                  })
                  .catch((error: unknown) => {
                    landing = Math.max(0, landing - 1);
                    throw error;
                  });
              },
            },
            onChange: readOnly ? undefined : keep,
            onCopyCanvas:
              !readOnly && isServerDrawn({ canvas, sample })
                ? () => setCopying(board.current)
                : undefined,
            openPlane,
            openStatistics,
            serverDrawn: isServerDrawn({ canvas, sample }),
            ...(question && {
              question: { board: question, tip: m.question_canvas_tip() },
            }),
            readOnly,
            saved: kept?.doc ?? saved,
          });
          setReady(true);
        } catch (error) {
          // The next Draw tries again, as every Draw mounted before. Mounted
          // ahead, it says nothing until then.
          mountNow.current = mount;
          if (!hiddenNow.current) setFailed({ error });
        }
      };
      if (hiddenNow.current) {
        // Mounting is a long task (240-430 ms at 4x CPU): ahead, it waits for
        // idle time, and Draw coming first mounts at once.
        cancelIdle = whenIdle(mount);
        mountNow.current = mount;
      } else mount();
    })();
    return () => {
      cancelled = true;
      cancelIdle?.();
      mountNow.current = null;
      // A note's size waiting on a pause in typing goes in first, as a change
      // of the board, so the last write below keeps it.
      board.current?.closeNoteSizes('save');
      // The last strokes are kept, not dropped with the timer.
      if (pending) void write();
      board.current?.unmount('save');
      board.current = null;
      setCopying(null);
    };
  }, [answering, canvas, draft, question, readOnly, sample, saved]);
  useEffect(() => {
    if (!failed) return;
    userToast({
      description: errorCopy(failed.error, m.drawing_answer_open_failed()),
      title: m.drawing_answer_open_failed(),
      variant: 'error',
    });
    close.current();
  }, [failed]);

  // The board's ☰ menu sits left of whichever Done shows (drawingBoard.css):
  // a phone's 8px from the top and the edge, a wider screen's 16px.
  useEffect(() => {
    const place = () => {
      const wide = wideDone.current?.offsetWidth ?? 0;
      const width = wide
        ? wide + 16
        : (phoneDone.current?.offsetWidth ?? 0) + 8;
      host.current?.style.setProperty('--capy-board-done-width', `${width}px`);
      host.current?.style.setProperty(
        '--capy-board-menu-top',
        wide ? '16px' : '8px'
      );
    };
    place();
    // A breakpoint hides one Done and shows the other; busy's spinner widens it.
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [busy]);

  /** Done; `anyway` skips the outside question (Done anyway, a time limit).
   * A Done pressed while one runs (a time limit during its upload) waits for
   * it, so the attempt is submitted with the drawing stored. */
  const finishing = useRef<Promise<void> | null>(null);
  const finish = (anyway = false): Promise<void> => {
    if (!finishing.current)
      finishing.current = finishNow(anyway).finally(() => {
        finishing.current = null;
      });
    return finishing.current;
  };
  const finishNow = async (anyway: boolean) => {
    const current = board.current;
    if (!current) return;
    if (readOnly || !onDone) return onClose();
    const stats = current.stats();
    const empty = stats.canvas.length === 0 && stats.blocks.length === 0;
    // A board the server may draw holds only what its picture renderer
    // draws (plan §5a, serverDrawn.ts); a student's answer never is. What it
    // can't draw keeps the board open.
    const refusal =
      !isServerDrawn({ canvas, sample }) || empty || anyway
        ? null
        : await current.refused();
    if (refusal) {
      userToast({ title: refusal, variant: 'error' });
      return;
    }
    // Pictures and marking are the area alone: anything outside it asks first.
    if (!empty && !anyway && current.outside()) {
      setOutside(true);
      return;
    }
    const saved = empty ? null : current.save();
    if (saved && saved.bytes > DRAWING_BOARD_MAX) {
      userToast({ title: m.drawing_answer_too_big(), variant: 'error' });
      return;
    }
    const tooMany = picturesRefusal(current.pictureCount());
    if (tooMany) {
      userToast({ title: tooMany, variant: 'error' });
      return;
    }
    setBusy(true);
    try {
      // The board as Done leaves it is on the device first: practice opens it
      // again from there, and a store that fails keeps it.
      await flushDraft.current();
      let value: DrawingValue | null = null;
      if (saved) {
        // The board's own pictures: the question's it points to stay the
        // question's, never sent or charged with the answer (Epo 2026-12-10).
        const pointed = new Set(opened.current?.pointed);
        const allFiles = await current.imageFiles();
        const over = pictureBytesRefusal(allFiles);
        if (over) {
          userToast({ title: over, variant: 'error' });
          return;
        }
        const files = allFiles.filter(({ id }) => !pointed.has(id));
        // One whose file could not be read stays on the board, shown as
        // missing (Epo 2026-12-10); a canvas keeps naming its asset.
        const read = new Set(files.map(({ id }) => id));
        const missing = current
          .images()
          .flatMap(({ id }) => (read.has(id) || pointed.has(id) ? [] : [id]));
        value = {
          board: saved.doc,
          image: await readAsDataUrl(await current.toImage()),
          // Kept in the page's memory under the canvas's draft key (or this
          // screen's), for the store or the check that sends them.
          pictures: holdDrawingPictures(draft ?? screen, files, missing),
        };
        // A store takes them, or fails and the next Done holds them again:
        // from then the stored drawing (an answer's) or the canvas's assets
        // (a question canvas's, a sample's) name them.
        if (store)
          try {
            value.drawing = (await store(value)) ?? undefined;
          } finally {
            releaseDrawingPictures(value);
          }
      } else if (store) await store(null);
      // Stored, the board has left the device; practice keeps its draft until
      // Check sends it (Epo 2026-11-06).
      if (draft && store)
        await deleteLocalDrawingDraft(draft).catch(() => undefined);
      onDone(value);
    } catch (error) {
      userToast({
        description: errorCopy(error, m.drawing_answer_capture_failed()),
        title: m.drawing_answer_capture_failed(),
        variant: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  // A time limit running out presses Done here (finishOpenDrawing), asking nothing.
  const latestFinish = useRef(finish);
  latestFinish.current = finish;
  useEffect(() => {
    if (hidden || readOnly || !onDone) return;
    return holdOpenDrawing(() => latestFinish.current(true));
  }, [hidden, onDone, readOnly]);
  // Put away, the board keeps no selection or keys, and no outside question.
  // Draw mounts a board not mounted yet, or fits one mounted ahead to the screen
  // as it is now.
  useEffect(() => {
    if (hidden) {
      setCopying(null);
      setOutside(false);
      board.current?.putAway();
    } else if (mountNow.current) mountNow.current();
    else board.current?.fit(fitPadding(readOnly));
  }, [hidden, readOnly]);

  const doneButton = (ref?: React.Ref<HTMLButtonElement>) => (
    <Button
      className={UNDER_CARD}
      disabled={!ready || busy}
      onClick={() => finish()}
      ref={ref}
      variant={readOnly ? 'outline' : 'dark'}
    >
      {busy && <Spinner className="size-4" />}
      {readOnly ? m.action_close() : m.drawing_board_done()}
    </Button>
  );

  return createPortal(
    <div
      aria-hidden={hidden || undefined}
      aria-label={pinned.title}
      aria-modal="true"
      // Out of sight by opacity: BlockSuite shows its cards with an inline
      // `visibility: visible`, which beats a hidden parent. `inert` keeps
      // pointers off it.
      // The board has no ground of its own (drawingBoard.css): the screen's
      // is the panel's colour, as on the Canvas tab, and hides the page under it.
      className={cn(
        'answer-board fixed inset-0 z-50 bg-surface',
        hidden && 'opacity-0'
      )}
      // The dialog under it turns pointers off; the page takes them back
      // while this is shown (tailwind.css, OverDialog).
      data-over-dialog={inDialog || undefined}
      inert={hidden}
      ref={screenRef}
      role="dialog"
    >
      {/* A bank question's dialog sits under it (Epo 2026-12-08). */}
      {inDialog && !hidden && <OverDialog area={screenRef} />}
      <div className="absolute inset-0 [&>div]:h-full" ref={host} />
      {planeEditor}
      {statisticsEditor}
      {copying && !hidden && copying === board.current && (
        <Suspense fallback={null}>
          <CopyCanvasDialog
            onAdd={(addition, files) => {
              if (board.current !== copying || hiddenNow.current) return;
              const over = pictureBytesRefusal(
                copying.images(),
                [...files.values()].reduce((sum, file) => sum + file.size, 0)
              );
              if (over) throw new CopyError(over);
              copying.addCopy(addition, files);
              copying.fit(fitPadding(readOnly));
              setCopying(null);
            }}
            onClose={() => setCopying(null)}
            prepare={copying.prepareCopy}
            sample={sample}
          />
        </Suspense>
      )}
      {!ready && (
        <div className="absolute inset-0 grid place-items-center">
          <Spinner />
        </div>
      )}
      {/* Phones: one line under a top bar, unfolding over the board (P2, P3). */}
      <div
        className={cn(
          'absolute inset-x-0 top-0 flex items-center gap-2 px-2 pt-2 md:hidden',
          UNDER_CARD
        )}
      >
        <button
          aria-expanded={unfolded}
          className="flex h-10 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-input border border-line bg-surface px-2.5 text-left"
          onClick={() => setUnfolded((open) => !open)}
          type="button"
        >
          <b className="shrink-0 leading-normal">{pinned.short}</b>
          <span className="min-w-0 flex-1 truncate leading-normal">
            {pinned.summary}
          </span>
          <Icon name={unfolded ? 'chevronUp' : 'chevronDown'} size={18} />
        </button>
        {/* Room for the board's two 40px undo and redo buttons, then Done. */}
        <span className="w-20 shrink-0" />
        {doneButton(phoneDone)}
      </div>
      {unfolded && (
        <aside
          aria-label={pinned.title}
          className={cn(
            'absolute inset-x-2 top-14 flex max-h-[60dvh] flex-col gap-2 overflow-y-auto rounded-card border border-line bg-surface p-3.5 shadow-sm md:hidden',
            UNDER_CARD
          )}
        >
          <PinnedHead marks={pinned.marks} title={pinned.title} />
          {pinned.body}
        </aside>
      )}
      {/* Wider screens: the card at the top left, hidden to a chip. */}
      <aside
        aria-label={pinned.title}
        className={cn(
          'absolute top-4 left-4 hidden max-h-[calc(100dvh-180px)] w-[340px] flex-col gap-2 overflow-y-auto rounded-card border border-line bg-surface p-3.5 shadow-sm md:flex',
          !shown && 'w-auto',
          UNDER_CARD
        )}
      >
        <PinnedHead
          marks={pinned.marks}
          onToggle={() => setShown((open) => !open)}
          shown={shown}
          title={pinned.title}
        />
        {shown && pinned.body}
      </aside>
      <div className={cn('absolute top-4 right-4 hidden md:block', UNDER_CARD)}>
        {doneButton(wideDone)}
      </div>
      <SimpleDialog
        footer={
          <>
            <Button
              onClick={() => {
                setOutside(false);
                finish(true);
              }}
              size="lg"
              variant="outline"
            >
              {m.question_canvas_outside_done_anyway()}
            </Button>
            <Button
              autoFocus
              onClick={() => setOutside(false)}
              size="lg"
              variant="dark"
            >
              {copy.keep()}
            </Button>
          </>
        }
        onClose={() => setOutside(false)}
        // Phones keep their header close; wider screens have the two buttons only (W1).
        onCloseClick={() => setOutside(false)}
        open={outside}
        showCloseButton={false}
        title={copy.title()}
      >
        <p className="text-[0.9375rem] sm:text-base">{copy.body()}</p>
      </SimpleDialog>
    </div>,
    document.body
  );
}

function PinnedHead({
  marks,
  onToggle,
  shown = true,
  title,
}: {
  marks: string;
  onToggle?: () => void;
  shown?: boolean;
  title: string;
}) {
  return (
    <div className="flex items-center gap-2">
      <b>{title}</b>
      <span className="t-meta text-fg-muted">{marks}</span>
      {onToggle && (
        <button
          aria-label={
            shown
              ? m.drawing_answer_hide_question()
              : m.drawing_answer_show_question()
          }
          className="-my-1 ml-auto grid size-8 cursor-pointer place-items-center rounded-input hover:bg-surface-hover-bg"
          onClick={onToggle}
          type="button"
        >
          <Icon name={shown ? 'minus' : 'plus'} size={18} />
        </button>
      )}
    </div>
  );
}
