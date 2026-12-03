/**
 * The films preview page (vite.config.ts beside it): one film in Capy's own
 * player, at `?film=` (default /film.cmv), titled `?name=`. With `?watch=`,
 * it polls that URL for the preview server's state, `{version, error}`: a
 * new version is a new export at the same URL, opened where the last one
 * was (FilmView keeps each film's time by its URL); an error shows above the
 * last good film. `window.capyFilm` is `cmv-manimgx inspect`'s.
 */
import { useEffect, useReducer, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './preview.css';
import { FormAlert } from '@/components/ui/FormAlert';
import type { DrawnPlayer } from '@/features/films/drawnPlayer';
import FilmView from '@/features/films/FilmView';
import { FileLoading } from '@/features/files/FileStates';

const query = new URLSearchParams(location.search);
const FILM = query.get('film') ?? '/film.cmv';
const NAME = query.get('name') ?? 'Film';
const WATCH = query.get('watch');
/** How often the server's state is asked for, ms. */
const POLL = 400;
document.title = NAME;

// the system's light or dark, as Capy's latte and mocha themes
const dark = matchMedia('(prefers-color-scheme: dark)');
const followSystem = () => {
  const root = document.documentElement;
  root.dataset.theme = dark.matches ? 'mocha' : 'latte';
  root.classList.toggle('dark', dark.matches);
};
followSystem();
dark.addEventListener('change', followSystem);

let drawn: DrawnPlayer | null = null;
let redraw = () => undefined as void;

const frames = (n: number) =>
  new Promise<void>((resolve) => {
    const step = (left: number) =>
      left ? requestAnimationFrame(() => step(left - 1)) : resolve();
    step(n);
  });

interface CapyFilm {
  /** The film column (the film, its bar and a task's Check), in CSS px. */
  box(): { height: number; width: number; x: number; y: number } | null;
  /** Whether the film is up: a video's first frame loaded, or a drawn
   * film's player fed up to `duration` seconds. */
  ready(duration: number): boolean;
  /** Shows the frame at `time`, stopped, with sliders (by index) set;
   * resolves once it is drawn, a fractal's final picture included. */
  show(time: number, values: Record<number, number>): Promise<void>;
}

declare global {
  interface Window {
    capyFilm: CapyFilm;
  }
}

window.capyFilm = {
  box() {
    const surface = document.querySelector('#root canvas, #root video');
    const rect = surface?.closest('.flex-col')?.getBoundingClientRect();
    return rect
      ? { height: rect.height, width: rect.width, x: rect.x, y: rect.y }
      : null;
  },
  ready(duration) {
    const video = document.querySelector('video');
    if (video) return video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
    return !!drawn && drawn.duration >= duration - 0.05;
  },
  async show(time, values) {
    const video = document.querySelector('video');
    if (video) {
      const seeked = new Promise((resolve) =>
        video.addEventListener('seeked', resolve, { once: true })
      );
      video.pause();
      video.currentTime = time;
      await seeked;
    } else if (drawn) {
      drawn.pause();
      drawn.time = time;
      for (const [k, value] of Object.entries(values))
        drawn.slide(Number(k), value);
    }
    redraw();
    // a fractal's first draw waits for its pipeline, and it refines to its
    // full count after the last move: wait for its final picture
    await frames(3);
    await drawn?.settled();
    await frames(2);
  },
};

/** The preview server's state; without `?watch=`, the film as it is. */
function useExports() {
  const [state, setState] = useState({
    error: null as string | null,
    version: WATCH ? 0 : 1,
  });
  useEffect(() => {
    if (!WATCH) return;
    const url = WATCH;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next: { error: string | null; version: number } = await (
          await fetch(url, { cache: 'no-store' })
        ).json();
        setState((now) =>
          now.version === next.version && now.error === next.error
            ? now
            : next
        );
      } catch {
        // the server is gone (Ctrl+C): what shows stays
      }
      timer = setTimeout(poll, POLL);
    };
    poll();
    return () => clearTimeout(timer);
  }, []);
  return state;
}

function Preview() {
  const { error, version } = useExports();
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  redraw = refresh;
  return (
    <div className="flex h-dvh flex-col bg-page text-fg">
      {error && (
        <div className="max-h-[40vh] shrink-0 overflow-auto px-6 pt-4 [&_p]:whitespace-pre-wrap [&_p]:font-mono [&_p]:text-xs">
          <FormAlert message={error} />
        </div>
      )}
      <div className="min-h-0 flex-1">
        {version > 0 ? (
          <FilmView
            key={version}
            name={NAME}
            onPlayer={(player) => {
              drawn = player;
            }}
            onRetry={() => location.reload()}
            url={FILM}
          />
        ) : (
          !error && <FileLoading />
        )}
      </div>
    </div>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<Preview />);
