import {
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import type { FilmDisplay } from '@/api/types';
import { userToast } from '@/components/ui/userToast';
import { FileError, FileLoading } from '@/features/files/FileStates';
import { FilmPlaceholder } from '@/features/films/FilmPlaceholder';
import { CannotShow } from '@/features/materials/CannotShow';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { cacheSource, hashesTo, readCachedSource } from '@/lib/sourceCache';
import { ThemeContext } from '@/theme/theme';
import type { FilmMeta } from './cmv';
import { type Chapter, type FilmControl, videoControl } from './control';
import { DrawnPlayer } from './drawnPlayer';
import { loadEngine, loadNoteEngine, webGpuReady } from './engine';
import { type FilmFit, FilmPlayer } from './FilmPlayer';
import type { FilmReply, FilmRequest } from './film.worker';

const WEBGPU_TOAST_KEY = 'capy-webgpu-toast';
let webGpuToasted = false;

/** Once a session (the tab's), the first drawn film that can't play says so
 * in a toast too: the page may hold more, each saying so in its own place. */
function toastNoWebGpu() {
  if (webGpuToasted) return;
  webGpuToasted = true;
  try {
    if (sessionStorage.getItem(WEBGPU_TOAST_KEY)) return;
    sessionStorage.setItem(WEBGPU_TOAST_KEY, '1');
  } catch {
    // storage refused: once a page
  }
  userToast({
    description: m.files_film_webgpu_toast_body(),
    title: m.files_film_webgpu_toast_title(),
    variant: 'error',
  });
}

/** Where each film was when its player let go (a film block scrolled away),
 * by file: it opens there again, paused, whatever link it comes back with. */
const resumeAt = new Map<string, number>();

type State =
  | { phase: 'loading' }
  | { phase: 'failed' }
  | { phase: 'no-webgpu' }
  | { meta: FilmMeta; phase: 'video'; src: string }
  | { meta: FilmMeta; phase: 'drawn' };

/** A CMV film (a ManimGX scene the user exported, cmv.ts): a video film in
 * the browser's <video>, a drawn film on ManimGX's player, both under Capy's
 * own controls (FilmPlayer). The file viewer gives it as much of the pane as
 * its proportions allow (Epo 2026-11-29: large before full screen);
 * `embedded` (a note's film block, a canvas card) fills its container's width
 * at the film's proportions, with no frame (Epo 2026-11-27); `contain` (a
 * canvas card) fits it inside its container's box instead; `onClose` (a
 * slide's picture) fills the box with the bar over the film and a ×. */
export default function FilmView({
  contain = false,
  display,
  dark,
  embedded = false,
  fresh = false,
  id,
  name,
  onClose,
  onForm,
  onPlayer,
  onRetry,
  onSettings,
  sha,
  still,
  url,
}: {
  contain?: boolean;
  display?: FilmDisplay;
  dark?: boolean;
  embedded?: boolean;
  /** Open on its first frame, not where it rests elsewhere on the page
   * (Insert › Manim film's still; Epo 2026-11-30, "use first frame"). */
  fresh?: boolean;
  /** The film's file id: where it was is kept by it. */
  id: string;
  name: string;
  onClose?: () => void;
  onForm?: (form: FilmMeta['form']) => void;
  /** Given a drawn film's player once it is up, and null as it goes: the
   * films preview's inspect hook (bench/manim/scripts/preview). */
  onPlayer?: (player: DrawnPlayer | null) => void;
  onRetry?: () => void;
  onSettings?: (drawn: boolean) => void;
  /** The file's SHA-256, which its device copy is kept under
   * (sourceCache.ts); a film without one is only downloaded. */
  sha?: string;
  /** The readable file’s saved first frame, only requested without WebGPU. */
  still?: string;
  url: string;
}) {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [resume] = useState(() =>
    fresh ? new Map<string, number>() : resumeAt
  );
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  // a drawn film's take, kept for its life: a film that rests (its player
  // and engine gone) wakes from it without converting the film again
  const takes = useRef<Uint8Array[]>([]);
  // its last second has arrived (it plays as it downloads)
  const whole = useRef(false);
  const player = useRef<DrawnPlayer | null>(null);
  // its last picture while it rests and until it is drawn again
  const [failedStill, setFailedStill] = useState<string>();
  const [poster, setPoster] = useState<string | null>(null);
  const [resting, setResting] = useState(false);
  // a play asked for while it rested (or before its player was up)
  const wantPlay = useRef(false);
  // its speed and theme, kept while it rests
  const rate = useRef(1);
  const paper = useRef(false);
  // FilmPlayer's play-or-pause, for a click on the film
  const toggle = useRef<(() => void) | null>(null);
  // the drawn player's poses and hover changed: FilmPlayer draws again
  const [, changed] = useReducer((n: number) => n + 1, 0);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const formReady = useEffectEvent((form: FilmMeta['form']) => onForm?.(form));
  const playerChanged = useEffectEvent((up: DrawnPlayer | null) =>
    onPlayer?.(up)
  );

  useEffect(() => {
    const worker = new Worker(new URL('./film.worker.ts', import.meta.url), {
      type: 'module',
    });
    let src: string | undefined;
    let meta: FilmMeta | undefined;
    // its last take or its video is in, and whether the worker still owes
    // the downloaded file: it is let go once both are settled
    let finished = false;
    let owed = false;
    const settle = () => {
      if (finished && !owed) worker.terminate();
    };
    // the effect ended or the film failed: a late WebGPU answer changes nothing
    let over = false;
    takes.current = [];
    whole.current = false;
    paper.current = false;
    setState({ phase: 'loading' });
    setPoster(null);
    setResting(false);
    worker.addEventListener('message', (event: MessageEvent<FilmReply>) => {
      const reply = event.data;
      if (reply.type === 'meta') {
        const film = reply.meta;
        meta = film;
        formReady(film.form);
        if (film.form !== 'drawn') return;
        webGpuReady().then((ready) => {
          if (over) return;
          if (ready) {
            setState({ meta: film, phase: 'drawn' });
            return;
          }
          worker.terminate();
          setState({ phase: 'no-webgpu' });
          toastNoWebGpu();
        });
      } else if (reply.type === 'video' && meta) {
        src = URL.createObjectURL(new Blob([reply.mp4], { type: 'video/mp4' }));
        setState({ meta, phase: 'video', src });
        finished = true;
        settle();
      } else if (reply.type === 'take') {
        const bytes = new Uint8Array(reply.bytes);
        takes.current.push(bytes);
        whole.current = reply.done;
        player.current?.feed(bytes, reply.done);
        // Its last: the worker's decoded arrays (hundreds of MB on a 3D
        // film) are let go now, not when the film is.
        if (reply.done) {
          finished = true;
          settle();
        }
      } else if (reply.type === 'file') {
        owed = false;
        settle();
        const bytes = new Uint8Array(reply.bytes);
        if (sha)
          void hashesTo(sha, bytes).then((ok) => {
            if (ok) void cacheSource(sha, bytes, undefined, true);
          });
      } else {
        over = true;
        setState({ phase: 'failed' });
      }
    });
    worker.addEventListener('error', () => {
      over = true;
      setState({ phase: 'failed' });
    });
    // This device's copy when it has one, else the download, kept once whole.
    void (sha ? readCachedSource(sha) : Promise.resolve(null)).then((copy) => {
      if (over) return;
      if (copy) {
        worker.postMessage({ bytes: copy.buffer } satisfies FilmRequest, [
          copy.buffer,
        ]);
        return;
      }
      owed = !!sha;
      worker.postMessage({ keep: owed, url } satisfies FilmRequest);
    });
    return () => {
      over = true;
      worker.terminate();
      if (src) URL.revokeObjectURL(src);
    };
  }, [sha, url]);

  const drawn = state.phase === 'drawn';
  const meta = drawn ? state.meta : null;
  const filmWidth = meta?.width ?? 0;
  const transparent = drawn && !!display?.transparent;
  const theme = useContext(ThemeContext);
  const light = transparent && !(dark ?? theme?.isDark);
  // Transparent scenes follow the page's ink. Keep the viewer's own choice
  // when leaving the preview, including across a resting player's wake.
  const applyDisplay = useEffectEvent((p: DrawnPlayer) => {
    p.transparent = transparent;
    p.theme = transparent ? light : paper.current;
  });
  useEffect(() => {
    if (player.current) applyDisplay(player.current);
    setResting(false);
  }, [transparent, light]);
  const inNote = embedded && !contain && !onClose;
  useEffect(() => {
    if (!meta || resting) return;
    let cancelled = false;
    let release: (() => void) | undefined;
    const engine = inNote ? loadNoteEngine(() => cancelled) : loadEngine();
    engine.then(
      (loaded) => {
        if (!loaded) return;
        release = loaded.release;
        if (cancelled || !(box.current && canvas.current)) {
          release();
          return;
        }
        try {
          player.current = new DrawnPlayer(
            loaded.engine,
            box.current,
            canvas.current,
            filmWidth,
            resume.get(id) ?? 0,
            {
              onChange: changed,
              onDrawn: () => setPoster(null),
              onError: () => setState({ phase: 'failed' }),
              onRest: () => {
                // a WebGPU canvas reads back the picture it last showed
                setPoster(canvas.current?.toDataURL() ?? null);
                setResting(true);
              },
              onToggle: () => toggle.current?.(),
            }
          );
          player.current.setLive(meta.sliders ?? [], meta.live ?? []);
          player.current.rate = rate.current;
          applyDisplay(player.current);
        } catch {
          setState({ phase: 'failed' });
          return;
        }
        takes.current.forEach((bytes, i) => {
          player.current?.feed(
            bytes,
            whole.current && i === takes.current.length - 1
          );
        });
        if (wantPlay.current) toggle.current?.();
        wantPlay.current = false;
        playerChanged(player.current);
        changed();
      },
      () => {
        if (!cancelled) setState({ phase: 'failed' });
      }
    );
    return () => {
      cancelled = true;
      if (player.current) {
        playerChanged(null);
        resume.set(id, player.current.destroy());
      }
      player.current = null;
      release?.();
    };
  }, [meta, filmWidth, resting, id, inNote]);

  // a drawn film's controls: its player, or while that isn't up (loading, or
  // resting) where it will be
  const drawnControl = useMemo((): FilmControl | null => {
    if (!meta) return null;
    const wake = () => setResting(false);
    return {
      get duration() {
        return meta.frames / meta.fps;
      },
      pause: () => player.current?.pause(),
      play: (until) => {
        if (player.current) player.current.play(until);
        else {
          wantPlay.current = true;
          wake();
        }
      },
      get playing() {
        return player.current?.playing ?? false;
      },
      get rate() {
        return rate.current;
      },
      set rate(r) {
        rate.current = r;
        if (player.current) player.current.rate = r;
      },
      get time() {
        return player.current?.time ?? resume.get(id) ?? 0;
      },
      set time(t) {
        if (player.current) player.current.time = t;
        else {
          resume.set(id, t);
          wake();
        }
      },
    };
  }, [meta, id]);
  const videoFilm = useMemo(() => video && videoControl(video), [video]);

  if (embedded && state.phase === 'failed')
    return <CannotShow label={m.film_cannot_show()} />;
  if (embedded && state.phase === 'no-webgpu') {
    if (!still || failedStill === still)
      return <CannotShow label={m.files_film_webgpu_title()} />;
    return (
      <figure
        className={cn(
          'flex flex-col items-center justify-center',
          contain && 'size-full'
        )}
      >
        <img
          alt={name}
          className="min-h-0 w-full object-contain"
          draggable={false}
          onError={() => setFailedStill(still)}
          src={still}
        />
        <figcaption className="max-w-full text-center font-sans text-fg-muted text-xs">
          {m.files_film_webgpu_still()}
        </figcaption>
      </figure>
    );
  }
  if (embedded && state.phase === 'loading')
    return <FilmPlaceholder hideControls={!inNote || display?.hideControls} />;
  if (state.phase === 'failed') return <FileError onRetry={onRetry} />;
  if (state.phase === 'no-webgpu')
    return (
      <FileError
        message={m.files_film_webgpu_body()}
        title={m.files_film_webgpu_title()}
      />
    );
  if (state.phase === 'loading') return <FileLoading />;
  const { height, width } = state.meta;
  const fit: FilmFit = onClose
    ? 'overlay'
    : embedded
      ? contain
        ? 'contain'
        : 'width'
      : 'viewer';
  // none while it rests: its player is gone
  const drawnFilm = state.phase === 'drawn' && !resting ? player.current : null;
  const control = state.phase === 'video' ? videoFilm : drawnControl;
  const surface =
    state.phase === 'video' ? (
      <video
        className="absolute inset-0 size-full"
        onClick={() => toggle.current?.()}
        onError={() => setState({ phase: 'failed' })}
        onLoadedMetadata={(event) => {
          event.currentTarget.currentTime = resume.get(id) ?? 0;
          changed(); // its duration
        }}
        onSeeked={changed}
        ref={(element) => {
          setVideo(element);
          if (!element) return;
          return () => {
            resume.set(id, element.currentTime);
          };
        }}
        src={state.src}
      />
    ) : (
      <div className="absolute inset-0" ref={box}>
        <canvas
          className="absolute inset-0 size-full touch-pan-y"
          ref={canvas}
        />
        {poster && (
          <img
            alt=""
            className="absolute inset-0 size-full cursor-pointer"
            onPointerDown={(event) => {
              // it wakes where it was, stopped: a stopped slide's sliders
              // come back with it
              if (!resting || event.button !== 0) return;
              setResting(false);
            }}
            src={poster}
          />
        )}
      </div>
    );
  const film = (
    <FilmPlayer
      aspect={width / height}
      captions={rows(state.meta.captions)}
      chapters={rows(state.meta.slides)}
      control={control ?? STILL}
      drawn={drawnFilm}
      fit={fit}
      hideControls={display?.hideControls}
      name={name}
      onClose={onClose}
      onSettings={onSettings ? () => onSettings(drawn) : undefined}
      onTheme={(value) => {
        paper.current = value;
      }}
      singleFrame={state.meta.frames === 1}
      toggleRef={toggle}
      transparent={transparent}
    >
      {surface}
    </FilmPlayer>
  );
  if (fit === 'width') return film;
  if (fit === 'contain' || fit === 'overlay')
    return (
      <div className="grid size-full place-items-center [container-type:size]">
        {film}
      </div>
    );
  return (
    // the film as large as the pane holds at its proportions, at the top so
    // what shows under it (a task) moves nothing; a phone gives it the whole width
    <div className="grid h-full min-h-0 content-start justify-items-center [container-type:size] sm:p-6">
      {film}
    </div>
  );
}

/** A header's [start, end, text] rows as slides or captions. */
const rows = (list: [number, number, string][] = []): Chapter[] =>
  list.map(([start, end, title]) => ({ end, start, title }));

/** A video film's controls before its <video> is up. */
const STILL: FilmControl = {
  duration: 0,
  pause: () => undefined,
  play: () => undefined,
  playing: false,
  rate: 1,
  time: 0,
};
