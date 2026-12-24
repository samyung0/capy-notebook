import { parseHTML } from 'linkedom';
import { act } from 'react';
import { expect, it, vi } from 'vitest';

const { document, window } = parseHTML(
  '<!doctype html><html><body></body></html>'
);
Object.assign(globalThis, {
  document,
  IS_REACT_ACT_ENVIRONMENT: true,
  window,
});

const { linkFilms } = vi.hoisted(() => ({ linkFilms: vi.fn() }));
vi.mock('@/api/hooks', () => ({
  useLinkFilms: () => ({ mutate: linkFilms }),
  useOwnedFiles: vi.fn(),
  useOwnedMaterials: vi.fn(),
}));

const { createRoot } = await import('react-dom/client');
const { useCanvasLinks } = await import('./useCanvasMaterials');

it("links a paste's films into the canvas in one request, each once", async () => {
  let links: ReturnType<typeof useCanvasLinks>['links'] | undefined;
  function Board() {
    ({ links } = useCanvasLinks({
      canvasId: 'cv_1',
      create: vi.fn(),
      films: undefined,
      materials: [],
      open: vi.fn(),
      readAt: 0,
    }));
    return null;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(<Board />));
  // The quizzes and sets don't wait for the films.
  expect(links?.materials()).toEqual([]);
  expect(links?.films()).toBeUndefined();
  for (const id of ['f_1', 'f_2', 'f_1']) links?.linkFilm(id);
  await act(() => new Promise((r) => setTimeout(r, 0)));
  links?.linkFilm('f_3');
  await act(() => new Promise((r) => setTimeout(r, 0)));
  expect(linkFilms.mock.calls).toEqual([
    [{ fileIds: ['f_1', 'f_2'], materialId: 'cv_1' }],
    [{ fileIds: ['f_3'], materialId: 'cv_1' }],
  ]);
  await act(async () => root.unmount());
});
