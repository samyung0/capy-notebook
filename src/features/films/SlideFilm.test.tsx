import { parseHTML } from 'linkedom';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { getLocale, m } from '@/i18n';

/* A copied deck keeps the original film's id in its bytes: the slide's link
   plays the film's copy in the deck's own place, and the link itself when the
   resolve fails (Epo 2026-12-22, "Resolve through the copy"). The link's own
   read and playback link start with the lookup, and nothing plays until the
   lookup answers ("No extra wait", "Replay without waiting"). A link the
   reader cannot read never shows as gone while the lookup may still answer a
   copy they can. */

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
  links: [] as string[],
  read: [] as string[],
  state: 'copy' as 'copy' | 'failed' | 'pending',
  unreadable: [] as string[],
}));
vi.mock('@/api/hooks', () => ({
  useFile: (id: string) => {
    resolve.read.push(id);
    if (resolve.unreadable.includes(id))
      return { data: undefined, isError: true, isPending: false };
    return {
      data: { id, kind: 'film', name: 'wave.cmv' },
      isError: false,
      isPending: false,
    };
  },
  useFileLinks: (id: string) => {
    if (id) resolve.links.push(id);
    return {
      data: id ? { url: `https://film.test/${id}.cmv` } : undefined,
      isError: false,
      refetch: vi.fn(),
    };
  },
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
  expect(resolve.links).toContain('f_film');
  expect(played()).toBeUndefined();

  resolve.state = 'copy';
  await show('copy');
  await vi.waitFor(() => expect(played()).toBe('f_film_copy'));

  resolve.state = 'failed';
  await show('link');
  await vi.waitFor(() => expect(played()).toBe('f_film'));

  resolve.unreadable = ['f_film'];
  resolve.state = 'pending';
  await show('unreadable pending');
  expect(host.textContent).not.toContain(m.film_cannot_show());
  expect(played()).toBeUndefined();
  resolve.state = 'copy';
  await show('unreadable copy');
  await vi.waitFor(() => expect(played()).toBe('f_film_copy'));
  expect(host.textContent).not.toContain(m.film_cannot_show());
  await act(async () => root.unmount());
  host.remove();
});
