import { parseHTML } from 'linkedom';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { getLocale } from '@/i18n';

/* A copied deck keeps the original film's id in its bytes: the slide's link
   plays the film's copy in the deck's own place, and the link itself when the
   resolve fails (Epo 2026-12-22, "Resolve through the copy"). The link's own
   read starts with the lookup, and nothing plays until the lookup answers
   ("No extra wait"). */

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body></body></html>'
);
Object.assign(globalThis, {
  document,
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class {
    disconnect() {}
    observe() {}
  },
  window,
});

const resolve = vi.hoisted(() => ({
  read: [] as string[],
  state: 'copy' as 'copy' | 'failed' | 'pending',
}));
vi.mock('@/api/hooks', () => ({
  useFile: (id: string) => {
    resolve.read.push(id);
    return {
      data: { id, kind: 'film', name: 'wave.cmv' },
      isError: false,
      isPending: false,
    };
  },
  useFileLinks: (id: string) => ({
    data: id ? { url: `https://film.test/${id}.cmv` } : undefined,
    isError: false,
    refetch: vi.fn(),
  }),
  useSlideFilm: (_deckId: string, linkId: string) => {
    if (resolve.state === 'pending')
      return { data: undefined, isPending: true };
    return resolve.state === 'failed'
      ? { data: undefined, isPending: false }
      : { data: { fileId: `${linkId}_copy` }, isPending: false };
  },
}));
vi.mock('@/features/films/FilmView', () => ({
  default: ({ id }: { id: string }) => <div data-film-id={id} />,
}));

const { createRoot } = await import('react-dom/client');
const { SlideFilm } = await import('./SlideFilm');

it("plays the film's copy a slide link resolves to, or the link", async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const show = (key: string) =>
    act(async () =>
      root.render(
        <SlideFilm
          deckId="f_deck"
          key={key}
          linkId="f_film"
          onClose={vi.fn()}
          rect={{ height: 300, width: 400, x: 0, y: 0 }}
        />
      )
    );
  const played = () =>
    host.querySelector('[data-film-id]')?.getAttribute('data-film-id');

  resolve.state = 'pending';
  await show('pending');
  expect(resolve.read).toContain('f_film');
  expect(played()).toBeUndefined();

  resolve.state = 'copy';
  await show('copy');
  await vi.waitFor(() => expect(played()).toBe('f_film_copy'));

  resolve.state = 'failed';
  await show('link');
  await vi.waitFor(() => expect(played()).toBe('f_film'));
  await act(async () => root.unmount());
  host.remove();
});
