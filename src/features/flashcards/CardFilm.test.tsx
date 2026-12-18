import { parseHTML } from 'linkedom';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { getLocale, m } from '@/i18n';

/* A card's film never plays on the card (Epo 2026-12-18, "Always open to
   play"): the card shows its still under a play button, which opens the film
   in a dialog and leaves the card on its face; elsewhere the face still flips. */

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });

// The dialog's player is the films' own; here it only says it opened.
vi.mock('./CardFilmDialog', () => ({
  default: ({ fileId }: { fileId: string }) => (
    <div data-film-dialog={fileId} />
  ),
}));

const { createRoot } = await import('react-dom/client');
const { PublicFilmContext } = await import('@/features/films/publicFilm');
const { CardPreview } = await import('./CardStack');

/** Lets the film's read and the dialog's lazy module resolve. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });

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
  await settle();
  const play = host.querySelector<HTMLButtonElement>(
    `button[aria-label="${m.flashcards_play_film()}"]`
  );
  expect(read).toHaveBeenCalledWith('f_area', expect.anything());
  expect(play?.querySelector('img')?.getAttribute('src')).toBe(
    'https://still.test/area.webp'
  );

  await act(async () => play?.click());
  await settle();
  expect(host.querySelector('[data-film-dialog="f_area"]')).not.toBeNull();
  expect(host.textContent).not.toContain('Pi r squared');

  // A click on the face outside the play button flips it.
  const front = [...host.querySelectorAll('p')].find(
    (p) => p.textContent === 'Area of a circle'
  );
  await act(async () => front?.click());
  expect(host.textContent).toContain('Pi r squared');
  await act(async () => root.unmount());
  host.remove();
});
