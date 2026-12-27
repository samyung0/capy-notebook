import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { getLocale, m } from '@/i18n';

/* A signed-in reader who may view a shared note or set but not its films'
   files plays them through the item (Epo 2026-12-18): a note's film block in
   place, a card's film from its still in the dialog, and a card's film on the
   set's result page ("Result pages too"). */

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

// The item's read answers with the path it was asked. The reader's own read
// of every film is refused (404), or fetching again.
const { get, own } = vi.hoisted(() => ({
  get: vi.fn(async (path: string) => ({
    thumbnailUrl: `https://still.test${path}.webp`,
    url: `https://film.test${path}.cmv`,
  })),
  own: { refetching: false },
}));
vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  api: { get },
}));
vi.mock('@/api/hooks', async () => {
  const { ApiError } = await import('@/api/client');
  const refused = new ApiError(404, 'Not Found');
  return {
    useFile: () =>
      own.refetching
        ? { data: undefined, error: null, isError: false, isPending: true }
        : { data: undefined, error: refused, isError: true, isPending: false },
    useFileLinks: () => ({ data: undefined, isError: false, refetch: vi.fn() }),
  };
});
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/components/ui/Dialog', () => ({
  SimpleDialog: ({ children }: { children: ReactNode }) => (
    <div data-film-dialog>{children}</div>
  ),
}));
vi.mock('@/features/films/FilmView', () => ({
  default: ({ url }: { url: string }) => <div data-film-url={url} />,
}));

beforeEach(() => {
  own.refetching = false;
});

const { createRoot } = await import('react-dom/client');
const { ItemFilms } = await import('./ItemFilms');
const { FilmEmbed } = await import('./FilmEmbed');
const { CardPreview } = await import('@/features/flashcards/CardStack');
const { FlashcardResult } = await import(
  '@/features/flashcards/FlashcardResult'
);

/** Waits for `check` while the reads and the lazy modules resolve. */
const until = (check: () => void) =>
  vi.waitFor(
    async () => {
      await act(() => new Promise((r) => setTimeout(r, 10)));
      check();
    },
    { timeout: 4000 }
  );

it('plays a note film and a card film through the note the reader views', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  // A new tree of the same shape each time: rendering it again re-renders.
  const note = () => (
    <ItemFilms materialId="m_note">
      <FilmEmbed fileId="f_wave" />
      <CardPreview
        card={{
          back: '',
          film: { fileId: 'f_area' },
          front: 'Area',
          id: 'c',
        }}
      />
    </ItemFilms>
  );
  await act(async () => root.render(note()));
  const urls = () =>
    [...host.querySelectorAll('[data-film-url]')].map((film) =>
      film.getAttribute('data-film-url')
    );
  const play = () =>
    host.querySelector<HTMLButtonElement>(
      `button[aria-label="${m.flashcards_play_film()}"]`
    );
  await until(() => {
    expect(urls()).toEqual([
      'https://film.test/materials/m_note/films/f_wave.cmv',
    ]);
    expect(play()?.querySelector('img')?.getAttribute('src')).toBe(
      'https://still.test/materials/m_note/films/f_area.webp'
    );
  });
  expect(host.textContent).not.toContain(m.film_cannot_show());

  // The own read fetching again (another mount of the film, a reconnect)
  // leaves the film playing through the note, read once.
  own.refetching = true;
  await act(async () => root.render(note()));
  expect(urls()).toEqual([
    'https://film.test/materials/m_note/films/f_wave.cmv',
  ]);
  expect(get).toHaveBeenCalledWith(
    '/materials/m_note/films/f_wave',
    expect.anything()
  );
  expect(
    get.mock.calls.filter(([path]) => path.endsWith('/f_wave'))
  ).toHaveLength(1);
  own.refetching = false;

  await act(async () => play()?.click());
  await until(() =>
    expect(urls()).toContain(
      'https://film.test/materials/m_note/films/f_area.cmv'
    )
  );
  expect(host.querySelector('[data-film-dialog]')).not.toBeNull();
  await act(async () => root.unmount());
  host.remove();
});

// One a live editor just put there: it can arrive before its link is saved.
it('plays a film whose link lands a moment after it', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  get.mockRejectedValueOnce(new Error('not linked yet'));
  vi.useFakeTimers();
  try {
    await act(async () =>
      root.render(
        <ItemFilms materialId="m_live">
          <FilmEmbed fileId="f_late" />
        </ItemFilms>
      )
    );
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(host.textContent).toContain(m.film_cannot_show());
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(
      host.querySelector('[data-film-url]')?.getAttribute('data-film-url')
    ).toBe('https://film.test/materials/m_live/films/f_late.cmv');
  } finally {
    vi.useRealTimers();
  }
  await act(async () => root.unmount());
  host.remove();
});

it("shows a result card's film through the set it was studied in", async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <ItemFilms materialId="m_set">
        <FlashcardResult
          cards={[
            {
              back: '',
              backFilm: { fileId: 'f_wave' },
              front: 'Wave',
              id: 'c',
              ratings: [3],
            },
          ]}
        />
      </ItemFilms>
    )
  );
  const play = () =>
    host.querySelector<HTMLButtonElement>(
      `button[aria-label="${m.flashcards_play_film()}"]`
    );
  await until(() =>
    expect(play()?.querySelector('img')?.getAttribute('src')).toBe(
      'https://still.test/materials/m_set/films/f_wave.webp'
    )
  );
  await act(async () => play()?.click());
  await until(() =>
    expect(
      host.querySelector('[data-film-url]')?.getAttribute('data-film-url')
    ).toBe('https://film.test/materials/m_set/films/f_wave.cmv')
  );
  await act(async () => root.unmount());
  host.remove();
});

// Epo 2026-12-24: a graded quiz's films play through it while it is taken,
// marked and shown as results.
it("plays a graded quiz's film through its assignment", async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <ItemFilms assignmentId="as_1">
        <FilmEmbed fileId="f_wave" />
      </ItemFilms>
    )
  );
  await until(() =>
    expect(
      host.querySelector('[data-film-url]')?.getAttribute('data-film-url')
    ).toBe('https://film.test/assignments/as_1/films/f_wave.cmv')
  );
  await act(async () => root.unmount());
  host.remove();
});
