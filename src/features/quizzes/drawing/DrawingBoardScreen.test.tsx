import { parseHTML } from 'linkedom';
import type { ReactNode } from 'react';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { toBase64 } from '@/features/blocksuite/base64';
import { getLocale, m } from '@/i18n';
import type { DrawingValue } from './drawingValue';

/** A saved board: a block map, as a check sends it as board JSON. */
const SAVED = (() => {
  const doc = new Y.Doc();
  doc.getMap('blocks').set('page', new Y.Map());
  return toBase64(Y.encodeStateAsUpdate(doc));
})();

/* Done with something outside the area the pictures show asks first (Epo
   2026-11-23), and Done anyway goes on to the image. */

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
// Idle callbacks run when a test says so.
const idle = new Map<number, () => void>();
let idleId = 0;
Object.assign(window, {
  cancelIdleCallback: (id: number) => idle.delete(id),
  requestIdleCallback: (run: () => void) => {
    idle.set(++idleId, run);
    return idleId;
  },
});
Object.assign(globalThis, {
  // The page's own listeners (the plane editor's idle preload) go where a
  // browser's would.
  addEventListener: window.addEventListener.bind(window),
  document,
  IS_REACT_ACT_ENVIRONMENT: true,
  removeEventListener: window.removeEventListener.bind(window),
  window,
});

type MountOptions = {
  answerArea?: { label: string; movable?: boolean };
  fitPadding?: number[];
  images?: { none?: boolean; shrink?: (file: File) => Promise<Blob> };
  onChange?: () => void;
  question?: { board: string; tip: string };
  saved?: string;
  serverDrawn?: boolean;
};
const toImage = vi.hoisted(() =>
  vi.fn(() => Promise.resolve(new Blob(['x'], { type: 'image/webp' })))
);
// Done reads the picture at once, as a browser's reader would: jsdom's waits a
// task, which the steps below don't.
vi.stubGlobal(
  'FileReader',
  class {
    onload: (() => void) | null = null;
    result = '';
    readAsDataURL() {
      this.result = 'data:image/webp;base64,eA==';
      this.onload?.();
    }
  }
);
const putAway = vi.hoisted(() => vi.fn());
const refused = vi.hoisted(() =>
  vi.fn((): Promise<string | null> => Promise.resolve(null))
);
const fit = vi.hoisted(() => vi.fn());
const mountDrawingBoard = vi.hoisted(() =>
  vi.fn((_host: unknown, _options: MountOptions): unknown => undefined)
);
vi.mock('@/features/blocksuite/drawingBoard', () => ({ mountDrawingBoard }));
const fitImageOffThread = vi.hoisted(() =>
  vi.fn((file: File, _maxBytes: number) => Promise.resolve(file))
);
vi.mock('@/lib/fitImageOffThread', () => ({ fitImageOffThread }));
const boardImages = vi.hoisted(() =>
  vi.fn((): { file?: Blob; id: string }[] => [])
);
// The board's picture blocks, which its count reads (Epo 2026-12-11).
const pictureCount = vi.hoisted(() => vi.fn(() => 0));
const handle = {
  closeNoteSizes(_sizes: 'save' | 'drop') {},
  fit,
  imageFiles: () =>
    Promise.resolve(
      boardImages().flatMap(({ file, id }) => (file ? [{ file, id }] : []))
    ),
  images: boardImages,
  outside: () => true,
  pictureCount,
  putAway,
  refused,
  save: () => ({ bytes: 100, doc: SAVED }),
  snapshot: () => 'AA==',
  stats: () => ({
    blocks: [],
    bytes: 100,
    canvas: ['brush'],
    marks: 0,
  }),
  toImage,
  unmount() {},
};
mountDrawingBoard.mockImplementation(() => handle);
const userToast = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/userToast', () => ({ userToast }));
const deleteLocalDrawingDraft = vi.hoisted(() =>
  vi.fn(() => Promise.resolve())
);
const localDrawingDraft = vi.hoisted(() =>
  vi.fn(
    (_key: string): Promise<{ doc: string } | undefined> =>
      Promise.resolve(undefined)
  )
);
const saveLocalDrawingDraft = vi.hoisted(() =>
  vi.fn((_draft: unknown) => Promise.resolve())
);
const syncLocalDrawingPictures = vi.hoisted(() =>
  vi.fn((_draft: string, _added: unknown[], _onBoard: string[]) =>
    Promise.resolve()
  )
);
vi.mock('@/lib/localDb', () => ({
  deleteLocalDrawingDraft,
  localDrawingDraft,
  localDrawingPictures: () => Promise.resolve([]),
  saveLocalDrawingDraft,
  syncLocalDrawingPictures,
}));
vi.mock('@/components/ui/Dialog', () => ({
  SimpleDialog: ({
    children,
    footer,
    open,
    title,
  }: {
    children: ReactNode;
    footer: ReactNode;
    open: boolean;
    title: string;
  }) =>
    open && (
      <div role="alertdialog">
        <b>{title}</b>
        {children}
        {footer}
      </div>
    ),
}));

const { createRoot } = await import('react-dom/client');
const { default: DrawingBoardScreen } = await import('./DrawingBoardScreen');
const { PICTURE_BYTES_MAX } = await import('@/features/blocksuite/serverDrawn');
const { PICTURES_MAX } = await import('@/features/blocksuite/picturesMax');
const {
  drawingUpload,
  finishOpenDrawing,
  heldDrawingPictures,
  missingDrawingPictures,
} = await import('./drawingValue');

const PINNED = { body: null, marks: '', short: '1', summary: '', title: '1' };

const button = (label: string) =>
  [...document.querySelectorAll('button')].find(
    (b) => b.textContent === label
  ) as HTMLButtonElement;

it('asks before Done with drawing outside the area, and Done anyway makes the image', async () => {
  const root = createRoot(document.getElementById('root') as never);
  await act(async () =>
    root.render(
      <DrawingBoardScreen
        onClose={() => undefined}
        onDone={() => undefined}
        pinned={{ body: null, marks: '', short: '1', summary: '', title: '1' }}
      />
    )
  );
  await act(async () => button(m.drawing_board_done()).click());
  expect(document.querySelector('[role="alertdialog"] b')?.textContent).toBe(
    m.question_canvas_outside_title()
  );
  expect(toImage).not.toHaveBeenCalled();

  await act(async () =>
    button(m.question_canvas_outside_done_anyway()).click()
  );
  expect(toImage).toHaveBeenCalledOnce();
});

it("Done on a question canvas with a character the server can't draw names it and keeps the board open", async () => {
  refused.mockResolvedValueOnce(
    m.drawing_board_character_refused({ char: '\u05D0' })
  );
  userToast.mockClear();
  toImage.mockClear();
  const onDone = vi.fn();
  const root = createRoot(document.getElementById('root') as never);
  await act(async () =>
    root.render(
      <DrawingBoardScreen
        canvas
        onClose={() => undefined}
        onDone={onDone}
        pinned={PINNED}
      />
    )
  );
  const done = [...document.querySelectorAll('button')].filter(
    (b) => b.textContent === m.drawing_board_done()
  );
  await act(async () => done.at(-1)?.click());
  expect(userToast).toHaveBeenCalledWith({
    title: m.drawing_board_character_refused({ char: '\u05D0' }),
    variant: 'error',
  });
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(toImage).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

// E3 (Epo 2026-11-23): the teacher's canvas board moves its area and asks in
// the teacher's words. It takes pictures under the answer board's rule (Epo
// 2026-12-10, P8): each fitted within PICTURE_BYTES_MAX, at most
// PICTURES_MAX.
it("Done on a drawn sample with a character the server can't draw names it too", async () => {
  refused.mockResolvedValueOnce(
    m.drawing_board_character_refused({ char: '\u05D0' })
  );
  userToast.mockClear();
  const onDone = vi.fn();
  const root = createRoot(document.getElementById('root') as never);
  await act(async () =>
    root.render(
      <DrawingBoardScreen
        onClose={() => undefined}
        onDone={onDone}
        pinned={PINNED}
        sample
      />
    )
  );
  expect(mountDrawingBoard.mock.calls.at(-1)?.[1].serverDrawn).toBe(true);
  const done = [...document.querySelectorAll('button')].filter(
    (b) => b.textContent === m.drawing_board_done()
  );
  await act(async () => done.at(-1)?.click());
  expect(userToast).toHaveBeenCalledWith({
    title: m.drawing_board_character_refused({ char: '\u05D0' }),
    variant: 'error',
  });
  expect(onDone).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

it("a teacher's canvas moves its area, takes pictures as an answer board does, and asks in its own words", async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host as never);
  await act(async () =>
    root.render(
      <DrawingBoardScreen
        canvas
        onClose={() => undefined}
        onDone={() => undefined}
        pinned={PINNED}
      />
    )
  );
  const options = mountDrawingBoard.mock.calls.at(-1)?.[1];
  expect(options?.answerArea).toEqual({
    label: m.question_canvas_area(),
    movable: true,
  });
  expect(options?.images?.none).toBe(false);
  expect(options?.serverDrawn).toBe(true);
  const picture = new File(['x'], 'photo.png', { type: 'image/png' });
  await options?.images?.shrink?.(picture);
  expect(fitImageOffThread).toHaveBeenCalledWith(picture, PICTURE_BYTES_MAX);
  pictureCount.mockReturnValue(PICTURES_MAX);
  expect(() => options?.images?.shrink?.(picture)).toThrow(
    m.drawing_pictures_too_many({ max: PICTURES_MAX })
  );
  pictureCount.mockReturnValue(0);
  const done = [...host.ownerDocument.querySelectorAll('button')].filter(
    (b) => b.textContent === m.drawing_board_done()
  );
  await act(async () => done.at(-1)?.click());
  expect(
    [...document.querySelectorAll('[role="alertdialog"] b')].at(-1)?.textContent
  ).toBe(m.question_canvas_area_outside_title());
  expect(button(m.question_canvas_area_outside_keep())).toBeDefined();
  await act(async () => root.unmount());
});

// A student's board opens as a copy of the part's canvas, its parts the
// question's, with their tip.
it("opens a student's board from the canvas's board, with the question's tip", async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host as never);
  await act(async () =>
    root.render(
      <DrawingBoardScreen
        onClose={() => undefined}
        onDone={() => undefined}
        pinned={PINNED}
        question="QQ=="
      />
    )
  );
  const options = mountDrawingBoard.mock.calls.at(-1)?.[1];
  expect(options?.question).toEqual({
    board: 'QQ==',
    tip: m.question_canvas_tip(),
  });
  expect(options?.answerArea).toEqual({ label: m.drawing_answer_area() });
  await act(async () => root.unmount());
});

it('a time limit pressing Done during a Done waits for its upload', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host as never);
  let release: (id: string) => void = () => undefined;
  const store = vi.fn(
    (_value: unknown) =>
      new Promise<string | null>((resolve) => {
        release = resolve;
      })
  );
  const onDone = vi.fn();
  await act(async () =>
    root.render(
      <DrawingBoardScreen
        draft="assignment:at_1:p"
        onClose={() => undefined}
        onDone={onDone}
        pinned={PINNED}
        store={store}
      />
    )
  );
  let first: Promise<void> = Promise.resolve();
  await act(async () => {
    first = finishOpenDrawing();
  });
  let submitted = false;
  const timeLimit = finishOpenDrawing().then(() => {
    submitted = true;
  });
  await act(async () => undefined);
  expect(store).toHaveBeenCalledOnce();
  expect(submitted).toBe(false);
  // Done makes the picture under any marking (Epo 2026-12-02).
  expect(store.mock.calls[0][0]).toEqual({
    board: SAVED,
    image: 'data:image/webp;base64,eA==',
  });

  await act(async () => {
    release('dr_1');
    await Promise.all([first, timeLimit]);
  });
  expect(submitted).toBe(true);
  expect(onDone).toHaveBeenCalledWith({
    board: SAVED,
    drawing: 'dr_1',
    image: 'data:image/webp;base64,eA==',
  });
  // Stored, its draft goes.
  expect(deleteLocalDrawingDraft).toHaveBeenCalledWith('assignment:at_1:p');
  await act(async () => root.unmount());
});

it('keeps a practice drawing on the device after Done, until Check', async () => {
  deleteLocalDrawingDraft.mockClear();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host as never);
  const onDone = vi.fn();
  await act(async () =>
    root.render(
      <DrawingBoardScreen
        draft="quiz:qz_1:p"
        onClose={() => undefined}
        onDone={onDone}
        pinned={PINNED}
      />
    )
  );
  await act(async () => finishOpenDrawing());
  expect(onDone).toHaveBeenCalledOnce();
  expect(deleteLocalDrawingDraft).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

it("Done hands the board's pictures on with its value, and the device keeps them beside the draft", async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host as never);
  const file = new Blob(['abc'], { type: 'image/webp' });
  boardImages.mockReturnValue([{ file, id: 'hash1' }]);
  saveLocalDrawingDraft.mockClear();
  let options: MountOptions | undefined;
  mountDrawingBoard.mockImplementation((_host, mounted) => {
    options = mounted;
    return handle;
  });
  const onDone = vi.fn();
  await act(async () =>
    root.render(
      <DrawingBoardScreen
        draft="quiz:qz_1:p"
        onClose={() => undefined}
        onDone={onDone}
        pinned={PINNED}
      />
    )
  );
  // A change writes the draft, and the files the board holds.
  await act(async () => options?.onChange?.());
  await act(async () => finishOpenDrawing());
  // The picture's file goes to the device once, beside the draft.
  expect(syncLocalDrawingPictures.mock.calls).toEqual([
    ['quiz:qz_1:p', [{ file, id: 'hash1' }], ['hash1']],
  ]);
  const [value] = onDone.mock.calls[0];
  expect(heldDrawingPictures(value)).toEqual([{ file, id: 'hash1' }]);
  // A check or a store sends them in base64; a shared page's check doesn't.
  expect(await drawingUpload(value)).toMatchObject({
    pictures: [{ data: 'YWJj', sourceId: 'hash1' }],
  });
  expect(await drawingUpload(value, false)).not.toHaveProperty('pictures');
  boardImages.mockReturnValue([]);
  mountDrawingBoard.mockImplementation(() => handle);
  await act(async () => root.unmount());
});

// A save never fails on a picture it cannot load (Epo 2026-12-10): a
// canvas's Done with one whose file could not be read stores the board, the
// picture named as missing for its block to keep naming. Stored, the page
// lets its pictures go (review nit 1).
it("a canvas's Done with a picture it could not read keeps it as missing, and lets its pictures go once stored", async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host as never);
  const file = new Blob(['abc'], { type: 'image/webp' });
  boardImages.mockReturnValue([{ file, id: 'hash1' }, { id: 'hash2' }]);
  userToast.mockClear();
  let key: string | undefined;
  let held: { missing: string[]; pictures: unknown[] } | undefined;
  const store = vi.fn((value: DrawingValue | null) => {
    key = value?.pictures;
    held = value
      ? {
          missing: missingDrawingPictures(value),
          pictures: heldDrawingPictures(value),
        }
      : undefined;
    return Promise.resolve(null);
  });
  await act(async () =>
    root.render(
      <DrawingBoardScreen
        canvas
        onClose={() => undefined}
        onDone={() => undefined}
        pinned={PINNED}
        store={store}
      />
    )
  );
  await act(async () => finishOpenDrawing());
  expect(held).toEqual({
    missing: ['hash2'],
    pictures: [{ file, id: 'hash1' }],
  });
  expect(userToast).not.toHaveBeenCalled();
  const named = { board: '', image: '', pictures: key };
  expect(key).toBeDefined();
  expect(heldDrawingPictures(named)).toEqual([]);
  expect(missingDrawingPictures(named)).toEqual([]);
  // A store that fails lets them go too: the next Done holds them again.
  store.mockRejectedValueOnce(new Error('offline'));
  await act(async () => finishOpenDrawing());
  expect(heldDrawingPictures(named)).toEqual([]);
  boardImages.mockReturnValue([]);
  await act(async () => root.unmount());
});

// A student's board points to its question canvas's pictures (Epo
// 2026-12-10): Done sends only the student's own, and still counts the
// question's among the board's picture limit.
it("an answer's Done sends none of the question's pictures", async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host as never);
  const own = new Blob(['own'], { type: 'image/webp' });
  const question = new Blob(['question'], { type: 'image/png' });
  boardImages.mockReturnValue([
    { file: own, id: 'hash_own' },
    { file: question, id: 'hash_question' },
  ]);
  const onDone = vi.fn();
  await act(async () =>
    root.render(
      <DrawingBoardScreen
        onClose={() => undefined}
        onDone={onDone}
        pictures={{ pointed: ['hash_question'] }}
        pinned={PINNED}
      />
    )
  );
  expect(mountDrawingBoard.mock.calls.at(-1)?.[1].serverDrawn).toBe(false);
  await act(async () => finishOpenDrawing());
  const [value] = onDone.mock.calls[0];
  expect(heldDrawingPictures(value)).toEqual([{ file: own, id: 'hash_own' }]);
  expect(missingDrawingPictures(value)).toEqual([]);
  const large = new Blob([new Uint8Array(PICTURE_BYTES_MAX)]);
  boardImages.mockReturnValue([
    ...Array.from({ length: 10 }, (_, i) => ({ file: large, id: String(i) })),
    { file: question, id: 'hash_question' },
  ]);
  onDone.mockClear();
  userToast.mockClear();
  await act(async () => finishOpenDrawing());
  expect(onDone).not.toHaveBeenCalled();
  expect(userToast).toHaveBeenCalledWith(
    expect.objectContaining({
      title: m.drawing_pictures_too_large({ max: 10 }),
    })
  );
  // Seventeen picture blocks, though they show one file, are one too many: the
  // board counts its blocks (Epo 2026-12-11).
  boardImages.mockReturnValue([{ file: own, id: 'hash_own' }]);
  pictureCount.mockReturnValue(PICTURES_MAX + 1);
  onDone.mockClear();
  userToast.mockClear();
  await act(async () => finishOpenDrawing());
  expect(onDone).not.toHaveBeenCalled();
  expect(userToast).toHaveBeenCalledWith(
    expect.objectContaining({
      // An answer, which never holds a film, says pictures.
      title: m.drawing_pictures_too_many({ max: PICTURES_MAX }),
    })
  );
  boardImages.mockReturnValue([]);
  pictureCount.mockReturnValue(0);
  await act(async () => root.unmount());
});

it("closing the screen keeps a note's size waiting on a pause in the draft", async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host as never);
  saveLocalDrawingDraft.mockClear();
  let options: MountOptions | undefined;
  const closeNoteSizes = vi.fn(() => options?.onChange?.());
  mountDrawingBoard.mockImplementation((_host, mounted) => {
    options = mounted;
    // Saving the waiting size changes the board.
    return { ...handle, closeNoteSizes };
  });
  await act(async () =>
    root.render(
      <DrawingBoardScreen
        draft="quiz:qz_3:p"
        onClose={() => undefined}
        onDone={() => undefined}
        pinned={PINNED}
      />
    )
  );
  // Nothing changed since the last write: only the size waits.
  await act(async () => root.unmount());
  expect(closeNoteSizes).toHaveBeenCalledWith('save');
  expect(saveLocalDrawingDraft).toHaveBeenCalledOnce();
  mountDrawingBoard.mockImplementation(() => handle);
});

it('a board mounted ahead is out of sight and takes no time-limit Done until shown', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host as never);
  const onDone = vi.fn();
  const screen = (hidden: boolean) => (
    <DrawingBoardScreen
      draft="quiz:qz_2:p"
      hidden={hidden}
      onClose={() => undefined}
      onDone={onDone}
      pinned={PINNED}
    />
  );
  await act(async () => root.render(screen(true)));
  // Earlier tests leave their boards: this one is the last.
  const last = () => [...document.querySelectorAll('.answer-board')].at(-1);
  const board = last() as HTMLElement;
  expect(board.hasAttribute('inert')).toBe(true);
  await act(async () => finishOpenDrawing());
  expect(onDone).not.toHaveBeenCalled();

  // Draw shows the same board: it doesn't mount again.
  await act(async () => root.render(screen(false)));
  expect(last()).toBe(board);
  expect(board.hasAttribute('inert')).toBe(false);
  await act(async () => finishOpenDrawing());
  expect(onDone).toHaveBeenCalledOnce();

  // Put away again, it keeps no selection and takes no more keys.
  putAway.mockClear();
  await act(async () => root.render(screen(true)));
  expect(putAway).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
});

const runIdle = () =>
  act(async () => {
    for (const [id, run] of [...idle]) {
      idle.delete(id);
      run();
    }
  });

function practice(onDone = vi.fn(), onClose = vi.fn()) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host as never);
  const screen = (hidden: boolean) => (
    <DrawingBoardScreen
      draft="quiz:qz_3:p"
      hidden={hidden}
      onClose={onClose}
      onDone={onDone}
      pinned={PINNED}
      saved="SAVED"
    />
  );
  return {
    hide: () => act(async () => root.render(screen(true))),
    show: () => act(async () => root.render(screen(false))),
    unmount: () => act(async () => root.unmount()),
  };
}

it('a board ahead mounts in idle time or on Draw, and Draw fits it to the screen as it is then', async () => {
  mountDrawingBoard.mockClear();
  const ahead = practice();
  await ahead.hide();
  expect(mountDrawingBoard).not.toHaveBeenCalled();
  await runIdle();
  expect(mountDrawingBoard).toHaveBeenCalledOnce();
  // A tablet turned to a phone's width before Draw.
  fit.mockClear();
  Object.assign(window, { innerWidth: 600 });
  await ahead.show();
  expect(mountDrawingBoard).toHaveBeenCalledOnce();
  expect(fit).toHaveBeenCalledWith([72, 12, 96, 12]);
  await ahead.unmount();
  Object.assign(window, { innerWidth: 1280 });

  // Draw before the idle time mounts at once, and only once.
  mountDrawingBoard.mockClear();
  const early = practice();
  await early.hide();
  await early.show();
  expect(mountDrawingBoard).toHaveBeenCalledOnce();
  await runIdle();
  expect(mountDrawingBoard).toHaveBeenCalledOnce();
  await early.unmount();
});

it('a board ahead keeps no draft and leaves the device draft and the answer alone', async () => {
  saveLocalDrawingDraft.mockClear();
  deleteLocalDrawingDraft.mockClear();
  localDrawingDraft.mockResolvedValueOnce({ doc: 'DRAFT' });
  // BlockSuite settling a note card's height writes to the board as it mounts.
  mountDrawingBoard.mockImplementationOnce((_host, options) => {
    options.onChange?.();
    return handle;
  });
  const onDone = vi.fn();
  const ahead = practice(onDone);
  await ahead.hide();
  await runIdle();
  expect(mountDrawingBoard.mock.lastCall?.[1].saved).toBe('DRAFT');
  await ahead.unmount();
  expect(saveLocalDrawingDraft).not.toHaveBeenCalled();
  expect(deleteLocalDrawingDraft).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();
});

it('the last strokes go to the device at once on Done, and on teardown', async () => {
  saveLocalDrawingDraft.mockClear();
  const onDone = vi.fn();
  const board = practice(onDone);
  await board.show();
  const stroke = () => mountDrawingBoard.mock.lastCall?.[1].onChange?.();
  // A stroke, then Done well within the draft's 800 ms.
  await act(async () => stroke());
  await act(async () => finishOpenDrawing());
  expect(saveLocalDrawingDraft).toHaveBeenCalledWith(
    expect.objectContaining({ doc: 'AA==', key: 'quiz:qz_3:p' })
  );
  expect(saveLocalDrawingDraft.mock.invocationCallOrder[0]).toBeLessThan(
    onDone.mock.invocationCallOrder[0]
  );

  await act(async () => stroke());
  await board.unmount();
  expect(saveLocalDrawingDraft).toHaveBeenCalledTimes(2);
});

it('a hidden mount that fails says nothing until Draw, and each Draw tries again', async () => {
  userToast.mockClear();
  mountDrawingBoard.mockClear();
  const fail = () => {
    throw new Error('no board');
  };
  mountDrawingBoard.mockImplementationOnce(fail).mockImplementationOnce(fail);
  const onClose = vi.fn();
  const onDone = vi.fn();
  const board = practice(onDone, onClose);
  await board.hide();
  await runIdle();
  expect(mountDrawingBoard).toHaveBeenCalledOnce();
  expect(userToast).not.toHaveBeenCalled();

  // Draw tries again; failing then, it says so and closes.
  await board.show();
  expect(mountDrawingBoard).toHaveBeenCalledTimes(2);
  expect(userToast).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledOnce();

  // The next Draw opens it.
  await board.hide();
  await board.show();
  expect(mountDrawingBoard).toHaveBeenCalledTimes(3);
  await act(async () => finishOpenDrawing());
  expect(onDone).toHaveBeenCalledOnce();
  expect(userToast).toHaveBeenCalledOnce();
  await board.unmount();
});
