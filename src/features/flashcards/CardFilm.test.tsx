import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { getLocale, m } from '@/i18n';

/* A card's film never plays on the card (Epo 2026-12-18, "Always open to
   play"): the card shows its still under a play button, which opens the film
   in a dialog and leaves the card on its face; elsewhere the face still flips.
   On a shared page the still is read once per film however often a flip
   remounts the face; Play reads the film afresh, as its link is short-lived. */

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body></body></html>'
);
Object.assign(globalThis, {
  document,
  IS_REACT_ACT_ENVIRONMENT: true,
  MutationObserver: window.MutationObserver,
  window,
});

// The dialog's shell and the films' own player only say what they got.
vi.mock('@/components/ui/Dialog', () => ({
  SimpleDialog: ({ children }: { children: ReactNode }) => (
    <div data-film-dialog>{children}</div>
  ),
}));
vi.mock('@/features/films/FilmView', () => ({
  default: ({ url }: { url: string }) => <div data-film-url={url} />,
}));

const { createRoot } = await import('react-dom/client');
const { PublicFilmContext } = await import('@/features/films/publicFilm');
const { CardPreview } = await import('./CardStack');

/** Waits until `ready` holds: the film's read and the dialog's lazy modules
 * resolve in their own time on a busy runner. */
const until = async (ready: () => unknown) => {
  // Each tick is its own act: React renders what resolved when an act ends.
  const end = Date.now() + 4000;
  while (!ready() && Date.now() < end)
    await act(() => new Promise((r) => setTimeout(r, 10)));
};

it('shows a film still and plays it in a dialog without flipping the card', async () => {
  const read = vi.fn(async () => ({
    thumbnailUrl: 'https://still.test/area.webp',
    url: 'https://film.test/area.cmv',
  }));
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <PublicFilmContext.Provider value={read}>
        <CardPreview
          card={{
            back: 'Pi r squared',
            film: { fileId: 'f_area' },
            front: 'Area of a circle',
            id: 'c',
          }}
        />
      </PublicFilmContext.Provider>
    )
  );
  const play = () =>
    host.querySelector<HTMLButtonElement>(
      `button[aria-label="${m.flashcards_play_film()}"]`
    );
  await until(() => play()?.querySelector('img'));
  expect(read).toHaveBeenCalledWith('f_area', expect.anything());
  expect(play()?.querySelector('img')?.getAttribute('src')).toBe(
    'https://still.test/area.webp'
  );

  // A click on the face outside the play button flips it; each flip mounts
  // the front's film again, and its still is not read again.
  const flip = async (text: string, ready: () => unknown) => {
    const face = [...host.querySelectorAll('p')].find(
      (p) => p.textContent === text
    );
    await act(async () => face?.click());
    await until(ready);
  };
  await flip('Area of a circle', () =>
    host.textContent?.includes('Pi r squared')
  );
  expect(host.textContent).toContain('Pi r squared');
  await flip('Pi r squared', () => play()?.querySelector('img'));
  expect(read).toHaveBeenCalledTimes(1);

  await act(async () => play()?.click());
  // The dialog, its player and the film view each load lazily.
  await until(() => host.querySelector('[data-film-url]'));
  expect(host.querySelector('[data-film-dialog]')).not.toBeNull();
  expect(
    host.querySelector('[data-film-url]')?.getAttribute('data-film-url')
  ).toBe('https://film.test/area.cmv');
  expect(read).toHaveBeenCalledTimes(2);
  await act(async () => root.unmount());
  host.remove();
});
