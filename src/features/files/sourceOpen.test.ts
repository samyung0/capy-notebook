import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post, readCachedSource, cacheSource, hashesTo, readKeptPages } =
  vi.hoisted(() => ({
    cacheSource: vi.fn(async () => {}),
    get: vi.fn(),
    hashesTo: vi.fn(async () => true),
    post: vi.fn(),
    readCachedSource: vi.fn(async (): Promise<Uint8Array | null> => null),
    readKeptPages: vi.fn(async (): Promise<ArrayBuffer | null> => null),
  }));
vi.mock('@/api/client', () => ({ api: { get, post } }));
vi.mock('@/lib/sourceCache', () => ({
  cacheSource,
  hashesTo,
  readCachedSource,
  readKeptPages,
}));
vi.mock('./sourceProvider', () => ({ warmSourceSocket: vi.fn() }));
// The rows a route reads before it opens a file: a deck in the Trash of a
// workspace its reader edits.
vi.mock('@/api/hooks', () => ({
  fileQuery: (id: string) => ({
    queryFn: async () => ({
      hasBytes: true,
      name: 'deck.pptx',
      trash: {},
      workspaceId: 'ws_1',
    }),
    queryKey: ['file', id],
  }),
  meQuery: () => ({
    queryFn: async () => ({
      account: { state: 'active' },
      filesEditable: true,
    }),
    queryKey: ['me'],
  }),
  workspaceQuery: (id: string) => ({
    queryFn: async () => ({ capabilities: { canEditContent: true } }),
    queryKey: ['workspace', id],
  }),
}));
vi.mock('./PptxView', () => ({}));

import { keepUndoPayloads, undoPayload } from '@/lib/undoPayloads';
import { prefetchOfficeFile } from './prefetchOfficeFile';
import {
  dropSourceOpens,
  type EarlyRead,
  holdSource,
  keepSourceOpen,
  leaveSourceOpen,
  prefetchSourceOpen,
  prefetchSourceView,
  readSourceLinks,
  type SourceEdit,
  takeSourceOpen,
} from './sourceOpen';

/** A request the test answers when it chooses, recording its abort. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const SESSION = {
  baseSourceSHA256: 'a'.repeat(64),
  epoch: 1,
  room: 'source:f_1:epoch:1',
  sourceURL: 'https://bucket.test/base',
};
const TOKEN = { epoch: 1, room: SESSION.room, token: 't', url: 'wss://c' };
/** The file's link, naming the same bytes as the session's base. */
const LINKS = {
  sourceSHA256: SESSION.baseSourceSHA256,
  url: 'https://bucket.test/file',
};
/** View reads the link, Edit the session. */
const answer = async (path: string) =>
  path.endsWith('/links') ? LINKS : SESSION;

let order: string[];
let fetches: { signal?: AbortSignal | null; url: string }[];
beforeEach(() => {
  order = [];
  fetches = [];
  get.mockReset();
  post.mockReset();
  readCachedSource.mockClear();
  cacheSource.mockClear();
  hashesTo.mockClear();
  readKeptPages.mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      order.push('base');
      fetches.push({ signal: init?.signal, url });
      return new Response(new Uint8Array([1, 2, 3]));
    })
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('opening a source from its route', () => {
  // Q122, review r1 L9: a source's session or token in a newer epoch drops
  // that file's agent Undo payloads made before it (their Undo would be
  // refused); another file's stay.
  it("drops a file's agent Undo payloads once its session or token shows a newer epoch", async () => {
    const payload = (operationId: string, documentId: string) => ({
      actorUserId: 'u_1',
      documentId,
      epoch: 1,
      issuedAt: Math.floor(Date.now() / 1000),
      mac: 'f'.repeat(64),
      operationId,
      updates: { source: 'dW5kbw==' },
    });
    keepUndoPayloads([
      payload('op_session', 'f_epoch'),
      payload('op_token', 'f_token'),
      payload('op_other', 'f_other'),
    ]);
    get.mockResolvedValue({ ...SESSION, epoch: 2, fileId: 'f_epoch' });
    post.mockResolvedValue({ ...TOKEN, room: 'source:f_token:epoch:2' });
    await takeSourceOpen('f_epoch', 'edit');
    expect(await undoPayload('op_session')).toBeUndefined();
    expect(await undoPayload('op_token')).toBeUndefined();
    expect(await undoPayload('op_other')).toBeDefined();
  });

  // Epo 2026-11-30: a view shows the file's own bytes, read through its
  // link as a PDF view reads them, never the source session.
  it("hands the view the file's link and bytes the route started, reading each once", async () => {
    get.mockImplementation(answer);
    prefetchSourceOpen('f_view', false);
    const open = await takeSourceOpen('f_view', 'view');
    expect(await open.base).toEqual(new Uint8Array([1, 2, 3]));
    expect(get).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledWith('/files/f_view/links', expect.anything());
    expect(fetches.map(({ url }) => url)).toEqual([LINKS.url]);
    // Taken once: a later open (Retry, another frame) reads again.
    await takeSourceOpen('f_view', 'view');
    expect(get).toHaveBeenCalledTimes(2);
  });

  // The route reads the link beside the file's row; the bytes wait for the
  // row to say the file is an Office file.
  it('reads the link before the row and downloads once the row says Office', async () => {
    get.mockImplementation(answer);
    const office = deferred<EarlyRead>();
    prefetchSourceView('f_early', office.promise);
    await vi.waitFor(() =>
      expect(get).toHaveBeenCalledWith(
        '/files/f_early/links',
        expect.anything()
      )
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetches).toEqual([]);
    office.resolve('bytes');
    const open = await takeSourceOpen('f_early', 'view');
    expect(await open.base).toEqual(new Uint8Array([1, 2, 3]));
    expect(get).toHaveBeenCalledOnce();
  });

  it("adds an editor's Edit part to the View read started with the row, downloading once", async () => {
    get.mockImplementation(answer);
    post.mockResolvedValue(TOKEN);
    prefetchSourceView('f_both', Promise.resolve('bytes'));
    prefetchSourceOpen('f_both', true);
    const view = await takeSourceOpen('f_both', 'view');
    const edit = await takeSourceOpen('f_both', 'edit');
    expect(await view.base).toEqual(new Uint8Array([1, 2, 3]));
    expect(await edit.base).toEqual(new Uint8Array([1, 2, 3]));
    expect(fetches).toHaveLength(1);
  });

  // Q875 A: a view of a file that is no Office file (a PDF, an image, text)
  // takes the link its route read beside the row, while it is unexpired.
  it("hands another file's view the link read beside its row, downloading nothing", async () => {
    const expiresAt = new Date(Date.now() + 60_000).toJSON();
    get.mockResolvedValue({ ...LINKS, expiresAt });
    prefetchSourceView('f_pdf', Promise.resolve('link'));
    expect((await readSourceLinks('f_pdf')).url).toBe(LINKS.url);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(get).toHaveBeenCalledOnce();
    expect(fetches).toEqual([]);
    // Taken once: a refetch reads again.
    await readSourceLinks('f_pdf');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('reads the link afresh when the one read beside the row has expired', async () => {
    const at = (ms: number) => new Date(Date.now() + ms).toJSON();
    get.mockResolvedValueOnce({ ...LINKS, expiresAt: at(-1000), url: 'old' });
    get.mockResolvedValueOnce({ ...LINKS, expiresAt: at(60_000) });
    prefetchSourceView('f_late', Promise.resolve('link'));
    expect((await readSourceLinks('f_late')).url).toBe(LINKS.url);
    expect(get).toHaveBeenLastCalledWith('/files/f_late/links');
  });

  // The early read's own signal, from its GET /files/{id}/links.
  const linkSignal = (fileId: string) =>
    (
      get.mock.calls.find(([path]) => path === `/files/${fileId}/links`)?.[1] as
        | { signal: AbortSignal }
        | undefined
    )?.signal;

  it('drops the early read when the row names no bytes or fails, leaving nothing to take', async () => {
    get.mockImplementation(answer);
    prefetchSourceView('f_empty', Promise.resolve(null));
    await vi.waitFor(() => expect(linkSignal('f_empty')?.aborted).toBe(true));
    prefetchSourceView('f_gone', Promise.reject(new Error('Not found')));
    await vi.waitFor(() => expect(linkSignal('f_gone')?.aborted).toBe(true));
    await readSourceLinks('f_gone');
    expect(get).toHaveBeenLastCalledWith('/files/f_gone/links');
  });

  // Q884 A: the route's leave and stay hooks stop an open no view took, its
  // download included, and keep the one for the file the route still names.
  it('stops the open when its route leaves the file or names another, keeping it while it stays', async () => {
    get.mockImplementation(answer);
    prefetchSourceView('f_left', Promise.resolve('bytes'));
    await vi.waitFor(() => expect(fetches).toHaveLength(1));
    keepSourceOpen('f_left');
    expect(fetches[0].signal?.aborted).toBe(false);
    leaveSourceOpen('f_left');
    expect(fetches[0].signal?.aborted).toBe(true);
    prefetchSourceView('f_closed', Promise.resolve('bytes'));
    keepSourceOpen(undefined);
    expect(linkSignal('f_closed')?.aborted).toBe(true);
  });

  it('starts the base download when the session arrives, not after the token', async () => {
    const token = deferred<typeof TOKEN>();
    get.mockImplementation(async () => {
      order.push('session');
      return SESSION;
    });
    post.mockImplementation(() => token.promise);
    const opening = takeSourceOpen('f_edit', 'edit');
    await vi.waitFor(() => expect(order).toEqual(['session', 'base']));
    order.push('token');
    token.resolve(TOKEN);
    const open: SourceEdit = await opening;
    expect(open.credentials).toBe(TOKEN);
    expect(order).toEqual(['session', 'base', 'token']);
  });

  // An Office file opened from the Trash takes no edits: its route starts
  // View alone, which reads the file's link like any other view.
  it('reads only the link of an Office file opened from the Trash', async () => {
    get.mockImplementation(answer);
    prefetchOfficeFile(new QueryClient(), 'f_trashed', {
      abortController: new AbortController(),
      preload: false,
    });
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
    // The link is read beside the row; the route decides once its rows answer.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const open = await takeSourceOpen('f_trashed', 'view');
    expect(await open.base).toEqual(new Uint8Array([1, 2, 3]));
    expect(get.mock.calls.map(([path]) => path)).toEqual([
      '/files/f_trashed/links',
    ]);
    expect(post).not.toHaveBeenCalled();
  });

  it('downloads the bytes of a link that names no hash, with no device copy read or kept', async () => {
    get.mockResolvedValue({ url: LINKS.url });
    const open = await takeSourceOpen('f_unhashed', 'view');
    expect(await open.base).toEqual(new Uint8Array([1, 2, 3]));
    expect(fetches.map(({ url }) => url)).toEqual([LINKS.url]);
    expect(readCachedSource).not.toHaveBeenCalled();
    expect(cacheSource).not.toHaveBeenCalled();
  });

  it("serves the bytes kept on the device for the file's hash", async () => {
    get.mockImplementation(answer);
    readCachedSource.mockResolvedValueOnce(new Uint8Array([9]));
    const open = await takeSourceOpen('f_cached', 'view');
    expect(await open.base).toEqual(new Uint8Array([9]));
    expect(readCachedSource).toHaveBeenLastCalledWith(LINKS.sourceSHA256);
    expect(fetches).toEqual([]);
  });

  // Q876 A: the pages kept for the bytes are read under the SHA-256 the
  // link named, once it answered.
  it("hands the view the link's SHA-256 and the pages kept for it", async () => {
    const pages = new ArrayBuffer(4);
    get.mockImplementation(answer);
    readKeptPages.mockResolvedValueOnce(pages);
    const open = await takeSourceOpen('f_kept', 'view');
    expect(open.sha).toBe(LINKS.sourceSHA256);
    expect(await open.kept()).toBe(pages);
    expect(readKeptPages).toHaveBeenCalledWith(LINKS.sourceSHA256);
  });

  // Q893 A: pages are kept only for bytes known to hash to the link's SHA-256:
  // the device's copy, or a download that passed the cache's hash check.
  it('says a download is checked only once it hashes to the SHA-256', async () => {
    get.mockImplementation(answer);
    hashesTo.mockResolvedValueOnce(false);
    const unchecked = await takeSourceOpen('f_corrupt', 'view');
    expect(await unchecked.checked).toBe(false);
    expect(cacheSource).not.toHaveBeenCalled();
    const checked = await takeSourceOpen('f_checked', 'view');
    expect(await checked.checked).toBe(true);
    await vi.waitFor(() =>
      expect(cacheSource).toHaveBeenCalledWith(
        LINKS.sourceSHA256,
        expect.any(Uint8Array),
        undefined,
        true
      )
    );
    readCachedSource.mockResolvedValueOnce(new Uint8Array([9]));
    hashesTo.mockClear();
    const cached = await takeSourceOpen('f_cached_checked', 'view');
    expect(await cached.checked).toBe(true);
    expect(hashesTo).not.toHaveBeenCalled();
  });

  // The access-loss property (Q876 A): a reader whose link read is refused
  // reads no kept pages and gets the link's own failure.
  it('reads no kept pages for a refused link, failing with its error', async () => {
    const refused = new Error('HTTP 403');
    get.mockRejectedValue(refused);
    await expect(takeSourceOpen('f_revoked', 'view')).rejects.toBe(refused);
    expect(readKeptPages).not.toHaveBeenCalled();
  });

  it('keeps one started open: a quick switch aborts the earlier download', async () => {
    get.mockImplementation(answer);
    prefetchSourceOpen('f_first', false);
    await vi.waitFor(() => expect(fetches).toHaveLength(1));
    prefetchSourceOpen('f_second', false);
    expect(fetches[0]?.signal?.aborted).toBe(true);
    await takeSourceOpen('f_second', 'view');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('drops an open nobody takes within 30 s', async () => {
    vi.useFakeTimers();
    const links = deferred<typeof LINKS>();
    get.mockImplementation(
      (_path: string, init: RequestInit) =>
        new Promise((resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          );
          void links.promise.then(resolve);
        })
    );
    prefetchSourceOpen('f_idle', false);
    const [, init] = get.mock.calls[0] as [string, RequestInit];
    const signal = init.signal!;
    vi.advanceTimersByTime(30_000);
    expect(signal.aborted).toBe(true);
    // The view mounting later reads afresh.
    get.mockImplementation(answer);
    vi.useRealTimers();
    await takeSourceOpen('f_idle', 'view');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('starts nothing for a file a view already shows, nor for another mode it was not started in', async () => {
    get.mockImplementation(answer);
    const release = holdSource('f_shown');
    prefetchSourceOpen('f_shown', false);
    expect(get).not.toHaveBeenCalled();
    release();
    prefetchSourceOpen('f_shown', false);
    expect(get).toHaveBeenCalledOnce();
    // Edit does not take a view's open.
    post.mockResolvedValue(TOKEN);
    await takeSourceOpen('f_shown', 'edit');
    expect(get).toHaveBeenLastCalledWith(
      '/files/f_shown/source-session',
      expect.anything()
    );
  });

  // Q608 A: an editor's open starts the View read, the edit session and the
  // room token together; the link and the session name one hash, downloaded
  // once, and each part goes to its own taker.
  it("starts an editor's View read, edit session and token together, downloading their bytes once", async () => {
    get.mockImplementation(answer);
    post.mockResolvedValue(TOKEN);
    prefetchSourceOpen('f_both', true);
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(get.mock.calls.map(([path]) => path).sort()).toEqual([
      '/files/f_both/links',
      '/files/f_both/source-session',
    ]);
    expect(post).toHaveBeenCalledOnce();
    const view = await takeSourceOpen('f_both', 'view');
    const edit = await takeSourceOpen('f_both', 'edit');
    expect(edit.credentials).toBe(TOKEN);
    expect(await view.base).toBe(await edit.base);
    expect(fetches).toHaveLength(1);
    // Neither taker read again.
    expect(get).toHaveBeenCalledTimes(2);
    // One open, marked (and its earlier marks cleared) once.
    expect(
      performance
        .getEntriesByName('capy:office:open', 'mark')
        .map((mark) => (mark as PerformanceMark).detail)
    ).toEqual([{ modes: 'view,edit' }]);
  });

  it('keeps the edit part when View is taken, and its base download while a part needs it', async () => {
    get.mockImplementation(answer);
    post.mockResolvedValue(TOKEN);
    prefetchSourceOpen('f_part', true);
    const viewer = new AbortController();
    const view = await takeSourceOpen('f_part', 'view', viewer.signal);
    await view.base;
    // The edit part waits for the editor; it was not dropped with the take.
    const edit = await takeSourceOpen('f_part', 'edit');
    expect(get).toHaveBeenCalledTimes(2);
    expect(await edit.base).toBe(await view.base);
    // A part dropped (another account) leaves the download the other still
    // waits on.
    prefetchSourceOpen('f_dropped', true);
    const taker = takeSourceOpen('f_dropped', 'view');
    dropSourceOpens();
    await (await taker).base;
    expect(fetches.at(-1)?.signal?.aborted).toBe(false);
  });

  // Q818 A: the View read made at open goes once Edit takes its part, so the
  // room turning read-only (or a reopen in View) reads afresh.
  it('reads View afresh after Edit took its part', async () => {
    get.mockImplementation(answer);
    post.mockResolvedValue(TOKEN);
    prefetchSourceOpen('f_stale', true);
    const edit = await takeSourceOpen('f_stale', 'edit');
    await takeSourceOpen('f_stale', 'view');
    expect(
      get.mock.calls.filter(([path]) => path === '/files/f_stale/links')
    ).toHaveLength(2);
    // Edit's download went on.
    await edit.base;
    expect(fetches[0]?.signal?.aborted).toBe(false);
  });

  // Q818 A: leaving a file opened in View before Edit took its part stops
  // that part, so the download they shared stops at unmount; a quick reopen
  // downloads the base once.
  it('stops the edit part and its download when the file is left before Edit', async () => {
    get.mockImplementation(answer);
    post.mockResolvedValue(TOKEN);
    prefetchSourceOpen('f_left', true);
    const release = holdSource('f_left');
    const viewer = new AbortController();
    void takeSourceOpen('f_left', 'view', viewer.signal);
    await vi.waitFor(() => expect(fetches).toHaveLength(1));
    viewer.abort();
    release();
    expect(fetches[0]?.signal?.aborted).toBe(true);
    prefetchSourceOpen('f_left', true);
    const again = holdSource('f_left');
    await (await takeSourceOpen('f_left', 'view')).base;
    expect(fetches.filter(({ signal }) => !signal?.aborted)).toHaveLength(1);
    again();
  });

  it("drops the previous account's started open when another account signs in", async () => {
    get.mockImplementation(answer);
    post.mockResolvedValue(TOKEN);
    prefetchSourceOpen('f_account', true);
    await vi.waitFor(() => expect(fetches).toHaveLength(1));
    dropSourceOpens();
    expect(fetches[0]?.signal?.aborted).toBe(true);
    // The new account's view reads its own session and token.
    await takeSourceOpen('f_account', 'edit');
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('stops the download when the session or token is refused', async () => {
    get.mockResolvedValue(SESSION);
    post.mockRejectedValue(new Error('403'));
    await expect(takeSourceOpen('f_refused', 'edit')).rejects.toThrow('403');
    await vi.waitFor(() => expect(fetches[0]?.signal?.aborted).toBe(true));
  });
});
