import { parseHTML } from 'linkedom';
import type { Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { SourceFile } from '@/api/types';
import type { SentPage } from './drawnPages';

// linkedom's document before react-dom/client loads, which reads it once.
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });
vi.mock('@/api/auth', () => ({
  authHeaders: async () => ({}),
  USE_MSW: false,
}));
const pdfRunPages = vi.fn();
vi.mock('./drawnPages', () => ({ pdfRunPages }));

const { act, useState } = await import('react');
const { createRoot } = await import('react-dom/client');
const { api } = await import('@/api/client');
const { PdfPageError } = await import('@/features/files/pdfPages');
const { pageKey } = await import('./makeQuiz');
const { useDrawnPicks } = await import('./useDrawnPicks');

const files = ['f_1', 'f_2'].map(
  (id) => ({ id, kind: 'pdf', name: `${id}.pdf` }) as SourceFile
);
const key = (fileId: string, page: number) => pageKey({ fileId, page });
let root: Root;

afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  pdfRunPages.mockReset();
});

/** The step's own state around the hook: picks, and the pages drawn. */
async function step(...picks: string[]) {
  let drawn: ReadonlyMap<string, SentPage> = new Map();
  let selected: ReadonlySet<string> = new Set();
  let pick!: (...more: string[]) => void;
  const undrawn = vi.fn();
  function Step() {
    const [picked, setPicked] = useState<ReadonlySet<string>>(new Set(picks));
    const [pages, setPages] = useState<ReadonlyMap<string, SentPage>>(
      new Map()
    );
    drawn = pages;
    selected = picked;
    pick = (...more) => setPicked((was) => new Set([...was, ...more]));
    useDrawnPicks(
      files,
      picked,
      pages,
      (fileId, sent) =>
        setPages((was) => {
          const next = new Map(was);
          for (const [page, image] of sent) next.set(key(fileId, page), image);
          return next;
        }),
      (file, failed) => {
        undrawn(file.id, failed);
        const gone = new Set(failed.map((page) => key(file.id, page)));
        setPicked((was) => new Set([...was].filter((one) => !gone.has(one))));
      }
    );
    return null;
  }
  root = createRoot(document.getElementById('root') as never);
  await act(async () => root.render(<Step />));
  return {
    drawn: () => [...drawn.keys()].sort(),
    pick: (...more: string[]) => act(async () => pick(...more)),
    selected: () => [...selected].sort(),
    undrawn,
  };
}

/** Draws every page but `bad`, which fails once its turn comes. */
const drawing =
  (bad?: number) =>
  async (
    _url: string,
    pages: number[],
    onDrawn: (page: number, sent: SentPage) => void
  ) => {
    for (const page of pages) {
      if (page === bad) throw new PdfPageError('broken', page);
      onDrawn(page, { jpegBase64: 'jpeg', layer: 'scan' });
    }
  };
const link = (minutes: number) => ({
  expiresAt: new Date(Date.now() + minutes * 60_000).toISOString(),
  url: 'https://files/f',
});

it('unpicks only the page that cannot be drawn, in any file', async () => {
  vi.spyOn(api, 'get').mockResolvedValue(link(5));
  pdfRunPages.mockImplementation(drawing(2));
  const { drawn, selected, undrawn } = await step(
    key('f_1', 1),
    key('f_1', 2),
    key('f_1', 3),
    key('f_2', 1)
  );
  const rest = [key('f_1', 1), key('f_1', 3), key('f_2', 1)];
  await act(() => vi.waitFor(() => expect(drawn()).toEqual(rest)));
  expect(selected()).toEqual(rest);
  expect(undrawn).toHaveBeenCalledExactlyOnceWith('f_1', [2]);
});

it('unpicks every pick of a file that cannot be opened', async () => {
  vi.spyOn(api, 'get').mockRejectedValue(new Error('offline'));
  const { selected, undrawn } = await step(key('f_1', 1), key('f_1', 2));
  await act(() => vi.waitFor(() => expect(selected()).toEqual([])));
  expect(undrawn).toHaveBeenCalledExactlyOnceWith('f_1', [1, 2]);
});

it("keeps a file's link until it is about to end", async () => {
  const get = vi.spyOn(api, 'get').mockResolvedValue(link(5));
  pdfRunPages.mockImplementation(drawing());
  const { drawn, pick } = await step(key('f_1', 1));
  await act(() => vi.waitFor(() => expect(drawn()).toHaveLength(1)));
  await pick(key('f_1', 2));
  await act(() => vi.waitFor(() => expect(drawn()).toHaveLength(2)));
  expect(get).toHaveBeenCalledTimes(1);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000);
  await pick(key('f_1', 3));
  await act(() => vi.waitFor(() => expect(drawn()).toHaveLength(3)));
  expect(get).toHaveBeenCalledTimes(2);
});
