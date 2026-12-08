import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { parseHTML } from 'linkedom';
import { afterEach, expect, it, vi } from 'vitest';
import type { SourceFile } from '@/api/types';
import { getLocale, m } from '@/i18n';

// The locale resolves before a window exists (see ItemsList.test.tsx), then
// linkedom's document goes in before react-dom/client loads.
getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });

// What each editor view was told about editing.
const views = vi.hoisted(() => ({
  // A test's own DOCX view chunk (officeViewChunks), and whether views read
  // their link through the real useFileLinks (GET answered by `get`).
  docxChunk: undefined as unknown,
  edits: [] as [string, boolean][],
  // /me's filesEditable.
  filesEditable: true,
  frozen: false,
  get: vi.fn(),
  mePending: false,
  // The workspace's owner, and the Retry processing calls and pending ids.
  owner: true,
  realLinks: false,
  retried: [] as unknown[],
  retrying: [] as string[],
  toasts: [] as string[],
  urls: [] as string[],
}));
vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  api: { get: views.get },
}));
vi.mock('@/api/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/hooks')>();
  const signed = () => ({
    data: { url: 'https://bytes.test/f' },
    isError: false,
    isPending: false,
  });
  return {
    fileLinksQuery: () => ({ queryKey: ['file-links'] }),
    // A test picks one for its whole run, so the hooks keep their order.
    useFileLinks: (...args: Parameters<typeof actual.useFileLinks>) =>
      (views.realLinks ? actual.useFileLinks : signed)(...args),
    useMe: () => ({
      data: views.mePending
        ? undefined
        : { filesEditable: views.filesEditable },
      isPending: views.mePending,
    }),
    useRetryFileProcessing: () => ({
      mutateAsync: async (request: unknown) => {
        views.retried.push(request);
      },
    }),
    useRetryingFileIds: () => views.retrying,
    useWorkspace: (id: string) => ({
      data: id
        ? {
            capabilities: { canEdit: true, canEditContent: true },
            isOwner: views.owner,
          }
        : undefined,
      isPending: false,
    }),
  };
});
vi.mock('@/features/workspace/retryProcessing', () => ({
  retryStartedToast: () => views.toasts.push('retry started'),
}));
vi.mock('@/features/workspace/WorkspaceHealth', () => ({
  useAccountFrozen: () => views.frozen,
}));
vi.mock('./DocxView', () => ({
  default: ({ canEdit }: { canEdit: boolean }) => {
    views.edits.push(['docx', canEdit]);
    return null;
  },
}));
vi.mock('./PdfView', () => ({
  default: ({ url }: { url: string }) => {
    views.urls.push(url);
    return null;
  },
}));
vi.mock('./officeViewChunks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./officeViewChunks')>();
  return {
    ...actual,
    officeViewChunks: {
      ...actual.officeViewChunks,
      get docx() {
        return (
          (views.docxChunk as
            | typeof actual.officeViewChunks.docx
            | undefined) ?? actual.officeViewChunks.docx
        );
      },
    },
  };
});
vi.mock('./SourceTextView', () => ({
  SourceTextView: ({ canEdit }: { canEdit: boolean }) => {
    views.edits.push(['text', canEdit]);
    return null;
  },
}));

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { renderToStaticMarkup } = await import('react-dom/server');
const { FileViewer } = await import('./FileViewer');

afterEach(() => {
  views.docxChunk = undefined;
  views.get.mockReset();
  views.realLinks = false;
  views.urls.length = 0;
  views.edits.length = 0;
  views.filesEditable = true;
  views.frozen = false;
  views.mePending = false;
  views.owner = true;
  views.retried.length = 0;
  views.retrying.length = 0;
  views.toasts.length = 0;
});

// Q875 A: a view whose code the route already loaded draws at once, with no
// Suspense fallback (whose 300 ms throttle held the frame). First in the file:
// a view's code loads once per page.
it('draws an Office view whose code is in without the Suspense fallback', async () => {
  const { officeViewChunks } = await import('./officeViewChunks');
  await officeViewChunks.docx();
  const file = {
    hasBytes: true,
    id: 'f_1',
    kind: 'doc',
    name: 'notes.docx',
    revision: 1,
    workspaceId: 'ws_1',
  } as SourceFile;
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <FileViewer file={file} />
    </QueryClientProvider>
  );
  expect(views.edits).toEqual([['docx', true]]);
});

const { chunk } = await import('@/lib/useLoadedChunk');
const DocxView = await import('./DocxView');

/** Renders `file` in a fresh root; `client` answers no retry on its own. */
async function show(file: Partial<SourceFile>) {
  document.body.innerHTML = '<div id="root"></div>';
  const root = createRoot(document.getElementById('root') as never);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <FileViewer
          file={
            {
              hasBytes: true,
              id: 'f_1',
              kind: 'doc',
              name: 'notes.docx',
              revision: 1,
              workspaceId: 'ws_1',
              ...file,
            } as SourceFile
          }
        />
      </QueryClientProvider>
    )
  );
  return root;
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

const press = (label: string) =>
  act(async () => {
    [...document.querySelectorAll('button')]
      .find((button) => button.textContent === label)
      ?.dispatchEvent(new window.Event('click', { bubbles: true }));
  });

// Q875 A: a view whose code is still loading shows the loader, not a
// Suspense fallback, and draws once the code arrives.
it("shows the loader while an Office view's code loads, then draws the view", async () => {
  let arrive!: () => void;
  views.docxChunk = chunk(
    () =>
      new Promise<typeof DocxView>((resolve) => {
        arrive = () => resolve(DocxView);
      })
  );
  const root = await show({});
  expect(views.edits).toEqual([]);
  expect(document.body.textContent).toContain(m.files_loading_preview());
  await act(async () => arrive());
  expect(views.edits).toEqual([['docx', true]]);
  root.unmount();
});

it("a failed Office view import reaches the viewer's error boundary, and Retry loads it again", async () => {
  let attempts = 0;
  views.docxChunk = chunk(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('chunk failed');
    return DocxView;
  });
  const root = await show({});
  await settle();
  expect(views.edits).toEqual([]);
  await press(m.error_action_retry());
  await settle();
  expect(attempts).toBe(2);
  expect(views.edits).toEqual([['docx', true]]);
  root.unmount();
});

// Q875 A: a file that is no Office file has its view take the link read its
// route started (readSourceLinks), and holds the file meanwhile; a failed
// read shows the link error, and Retry reads afresh.
it("a PDF view takes the route's link read, holds the file, and Retry reads afresh", async () => {
  views.realLinks = true;
  const { prefetchSourceView } = await import('./sourceOpen');
  const reads = () =>
    views.get.mock.calls.filter(([path]) => String(path).endsWith('/links'));
  views.get.mockImplementation(async (path: string) => {
    if (!path.endsWith('/links')) return [];
    if (reads().length === 1) throw new Error('links failed');
    return {
      expiresAt: new Date(Date.now() + 60_000).toJSON(),
      url: 'https://bytes.test/pdf',
    };
  });
  prefetchSourceView('f_pdf', Promise.resolve('link'));
  const root = await show({ id: 'f_pdf', kind: 'pdf', name: 'notes.pdf' });
  await settle();
  expect(reads()).toHaveLength(1);
  expect(document.body.textContent).toContain(m.error_file_body());
  // A loader run on a search change reads nothing while the view shows it.
  prefetchSourceView('f_pdf', Promise.resolve('link'));
  expect(reads()).toHaveLength(1);
  await press(m.error_action_retry());
  await settle();
  await settle();
  expect(reads()).toHaveLength(2);
  expect(views.urls).toEqual(['https://bytes.test/pdf']);
  root.unmount();
});

async function open(name: string, workspaceId: string) {
  document.body.innerHTML = '<div id="root"></div>';
  const root = createRoot(document.getElementById('root') as never);
  const file = {
    hasBytes: true,
    id: 'f_1',
    kind: name.endsWith('.md') ? 'md' : 'docx',
    name,
    revision: 1,
    workspaceId,
  } as SourceFile;
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <FileViewer file={file} />
      </QueryClientProvider>
    )
  );
  // The lazy views resolve on later turns.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  root.unmount();
  return views.edits.at(-1);
}

it("opens a standalone Office or text file's editor for its owner, read-only while frozen", async () => {
  expect(await open('notes.docx', '')).toEqual(['docx', true]);
  expect(await open('notes.md', '')).toEqual(['text', true]);
  views.frozen = true;
  expect(await open('notes.docx', '')).toEqual(['docx', false]);
  expect(await open('notes.md', '')).toEqual(['text', false]);
});

it("opens no standalone editor before the owner's account loads (E1)", async () => {
  // A frozen account reads as not frozen until it loads, and an Office view
  // picks its mode once: it waits, and text stays read-only meanwhile.
  views.mePending = true;
  expect(await open('notes.docx', '')).toBeUndefined();
  expect(await open('notes.md', '')).toEqual(['text', false]);
});

it("opens a workspace file's editor for a content editor", async () => {
  expect(await open('notes.docx', 'ws_1')).toEqual(['docx', true]);
  expect(await open('notes.md', 'ws_1')).toEqual(['text', true]);
});

// The mocks' /me, which mirrors Go's switch (src/mocks/db.ts).
const { FILES_EDITABLE } = await import('@/mocks/db');

it('opens every Office and text file in View while /me says files are view-only (Q853 A)', async ({
  skip,
}) => {
  skip(FILES_EDITABLE, 'files are editable');
  views.filesEditable = FILES_EDITABLE;
  expect(await open('notes.docx', 'ws_1')).toEqual(['docx', false]);
  expect(await open('notes.md', 'ws_1')).toEqual(['text', false]);
  expect(await open('notes.docx', '')).toEqual(['docx', false]);
  expect(await open('notes.md', '')).toEqual(['text', false]);
});

/** What the viewer shows for a file, with its buttons; `press` clicks one. */
async function screen(fields: Partial<SourceFile>, press?: string) {
  document.body.innerHTML = '<div id="root"></div>';
  const root = createRoot(document.getElementById('root') as never);
  const file = {
    hasBytes: true,
    id: 'f_old',
    isPayer: true,
    kind: 'doc',
    name: 'Essay draft.doc',
    revision: 1,
    status: 'ready',
    workspaceId: 'ws_1',
    ...fields,
  } as SourceFile;
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <FileViewer file={file} />
      </QueryClientProvider>
    )
  );
  const buttons = [...document.querySelectorAll('button')];
  const pressed = buttons.find((button) => button.textContent === press);
  await act(async () => {
    pressed?.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  const shown = {
    buttons: buttons.map((button) => button.textContent),
    disabled: buttons
      .filter((button) => button.hasAttribute('disabled'))
      .map((button) => button.textContent),
    text: document.body.textContent ?? '',
  };
  root.unmount();
  return shown;
}

// An old Office file that is not converted (mock A, Epo 2026-11-11).
const convertScreen = {
  buttons: [
    m.files_legacy_convert(),
    m.files_download_original({ name: 'Essay draft.doc' }),
  ],
  title: m.files_legacy_title(),
};
const todayScreen = {
  buttons: [m.files_download_original({ name: 'Essay draft.doc' })],
  title: m.files_preview_unavailable(),
};

it('offers the conversion on an old Office file that is ready or failed, to who may reprocess it', async () => {
  for (const fields of [
    { status: 'ready' },
    { status: 'failed' },
    // A file with no workspace, to its payer.
    { workspaceId: '' },
  ] as const) {
    const shown = await screen(fields);
    expect(shown.buttons).toEqual(convertScreen.buttons);
    expect(shown.text).toContain(convertScreen.title);
    expect(shown.text).toContain(
      m.files_legacy_body({ ext: '.doc', target: '.docx' })
    );
  }
});

it("keeps today's screen for a member, a frozen payer and a file that is no old Office file", async () => {
  views.owner = false;
  const member = await screen({});
  expect(member.buttons).toEqual(todayScreen.buttons);
  expect(member.text).toContain(todayScreen.title);
  expect(member.text).toContain(
    m.files_preview_unsupported_body({ ext: '.doc' })
  );
  views.owner = true;

  views.frozen = true;
  expect((await screen({ workspaceId: '' })).buttons).toEqual(
    todayScreen.buttons
  );
  views.frozen = false;

  const zip = await screen({ kind: 'unknown', name: 'archive.zip' });
  expect(zip.buttons).toEqual([
    m.files_download_original({ name: 'archive.zip' }),
  ]);
  expect(zip.text).toContain(todayScreen.title);
});

it('shows the loader with the converting label while an old Office file converts', async () => {
  for (const status of ['pending', 'processing'] as const) {
    const shown = await screen({ status });
    expect(shown.buttons).toEqual([]);
    expect(shown.text).toBe(m.files_converting());
  }
});

it("Convert sends the file's Retry processing, and stays off while one runs", async () => {
  await screen({}, m.files_legacy_convert());
  // The server uses the file's own parse mode; 'fast' names the route.
  expect(views.retried).toEqual([{ id: 'f_old', parseMode: 'fast' }]);
  expect(views.toasts).toEqual(['retry started']);

  views.retrying.push('f_old');
  const running = await screen({}, m.files_legacy_convert());
  expect(running.disabled).toEqual([m.files_legacy_convert()]);
});
