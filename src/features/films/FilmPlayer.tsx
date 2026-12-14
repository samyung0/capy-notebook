import {
  type CSSProperties,
  Fragment,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Button } from '@/components/ui/Button';
import { IconButton } from '@/components/ui/IconButton';
import { Menu, type MenuItem } from '@/components/ui/Menu';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import type { Chapter, FilmControl } from './control';
import type { DrawnPlayer } from './drawnPlayer';
import type { Slider } from './live';

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
/** The progress line and the bar under the film, px. */
const BAR = 54;
/** The slides list beside the film, px. */
const SIDE = 260;
/** From this width the slides list sits beside the film. */
const WIDE = 860;
/** Up to this film width the bar is narrow: tighter buttons. */
const NARROW = 520;

/** How the player takes its container: the file viewer's (as large as the
 * pane holds, at the top), a note's film block (its full width), a canvas card (fitted
 * inside its box) or a slide's picture (`overlay`: the film fills the box, a
 * compact bar over its bottom; Epo 2026-11-30, "in place A"). */
export type FilmFit = 'contain' | 'overlay' | 'viewer' | 'width';

const clock = (t: number) =>
  `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

/** The slide `t` is in: the last one begun (in a gap, the one before it;
 * before the first, the first). */
const slideAt = (chapters: Chapter[], t: number) =>
  chapters.reduce((at, c, k) => (t >= c.start ? k : at), 0);

// Follow Next and keyboard navigation inside a long list without scrolling
// the document that contains the film.
function revealSlide(row: HTMLButtonElement | null) {
  const list = row?.parentElement;
  if (!row || !list) return;
  const top = row.offsetTop;
  const bottom = top + row.offsetHeight;
  if (top < list.scrollTop) list.scrollTop = top;
  else if (bottom > list.scrollTop + list.clientHeight)
    list.scrollTop = bottom - list.clientHeight;
}

/** A slider's value as it shows: at its `digits`, inside its range, so the
 * value read is the value drawn from. */
const settle = (s: Slider, v: number) =>
  Math.min(s.max, Math.max(s.min, Number(v.toFixed(s.digits))));

/** A slider's keys, as a range input's: arrows a hundredth of the range (at
 * least one shown digit), Page keys a tenth, Home and End its ends. */
const SLIDER_KEYS: Record<string, (s: Slider, at: number) => number> = {
  ArrowDown: (s, at) => at - nudge(s, 100),
  ArrowLeft: (s, at) => at - nudge(s, 100),
  ArrowRight: (s, at) => at + nudge(s, 100),
  ArrowUp: (s, at) => at + nudge(s, 100),
  End: (s) => s.max,
  Home: (s) => s.min,
  PageDown: (s, at) => at - nudge(s, 10),
  PageUp: (s, at) => at + nudge(s, 10),
};
const nudge = (s: Slider, parts: number) =>
  Math.max(10 ** -s.digits, (s.max - s.min) / parts);

/** How near a slide's end (seconds) counts as at it: a drawn film holds on
 * the slide's last frame, a frame before its end. */
const AT_END = 0.1;

/** A stretch of a frame or two (a slide that is a picture with sliders):
 * nothing to play or seek. */
const isStill = (start: number, end: number) => end - start < 2 * AT_END;

/** Whether `t` is at the end of a stretch `start`–`end`: within AT_END; a
 * still one anywhere in it. */
const atEndOf = (t: number, start: number, end: number) =>
  t >= (isStill(start, end) ? start : end - AT_END);

/**
 * A film with Capy's controls under it (option D of the film controls mock,
 * Epo 2026-11-28): a thin progress line with a knob, play, speed and ⋮ on
 * the left; with slides (the scene's sections), the slide count, back and
 * Next on the right, then full screen at the far right (Epo
 * 2026-12-01), the film stopping at each slide's end, and the
 * slides listed beside the film when there's room. The same for a drawn film
 * and a video film. On a drawn film, the objects its author tagged pulse
 * faintly while it is stopped, and Reset puts back what its viewer moved.
 */
export function FilmPlayer({
  aspect,
  captions,
  chapters,
  children,
  control,
  drawn,
  fit,
  hideControls = false,
  singleFrame = false,
  transparent = false,
  onSettings,
  onTheme,
  name,
  onClose,
  toggleRef,
}: {
  aspect: number;
  captions: Chapter[];
  chapters: Chapter[];
  /** The film's own surface: its canvas or <video>. */
  children: ReactNode;
  control: FilmControl;
  drawn?: DrawnPlayer | null;
  fit: FilmFit;
  hideControls?: boolean;
  singleFrame?: boolean;
  transparent?: boolean;
  onSettings?: () => void;
  onTheme?: (paper: boolean) => void;
  name: string;
  /** A × over the film's corner (a slide's film). */
  onClose?: () => void;
  /** Set to the player's play-or-pause, for a click on a drawn film. */
  toggleRef?: RefObject<(() => void) | null>;
}) {
  const root = useRef<HTMLDivElement>(null);
  // a slide's film takes the keys from the slides as it opens
  const focusOnOpen = useCallback(
    (film: HTMLDivElement | null) => film?.focus({ preventScroll: true }),
    []
  );
  const [, setTick] = useState(0);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  const [space, setSpace] = useState<[number, number] | null>(null);
  const [full, setFull] = useState(false);
  const [listHidden, setListHidden] = useState(false);
  // full screen starts with the slides list hidden (Epo 2026-12-01)
  const [fullList, setFullList] = useState(false);
  const [captionsOn, setCaptionsOn] = useState(false);
  // the sliders' panel, open or folded; untouched, open unless the film is
  // narrow (a phone), where it would cover most of the film
  const [slidersOpen, setSlidersOpen] = useState<boolean>();
  // the last Check of a target, until the film moves on
  const [verdict, setVerdict] = useState<{
    distance: number;
    hit: boolean;
    id: number;
    version: number;
  } | null>(null);
  // where a slide that plays stops: its end
  const stopAt = useRef<number | null>(null);
  const seeking = useRef<{ resume: boolean; slide: number } | null>(null);

  useLayoutEffect(() => {
    const parent = root.current?.parentElement;
    if (!parent) return;
    const observer = new ResizeObserver(([entry]) => {
      const box = entry?.contentBoxSize[0];
      if (box) setSpace([box.inlineSize, box.blockSize]);
    });
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const change = () => {
      setFull(document.fullscreenElement === root.current);
      setFullList(false);
    };
    document.addEventListener('fullscreenchange', change);
    window.addEventListener('resize', refresh);
    return () => {
      document.removeEventListener('fullscreenchange', change);
      window.removeEventListener('resize', refresh);
    };
  }, [refresh]);

  // while it plays (and once as it stops): the clock, and a slide's end
  useEffect(() => {
    let frame = 0;
    let was = false;
    const loop = () => {
      frame = requestAnimationFrame(loop);
      const { playing } = control;
      if (!(playing || was)) return;
      was = playing;
      const end = stopAt.current;
      if (playing && end !== null && control.time >= end - 0.001) {
        control.pause();
        control.time = end - 0.001;
        stopAt.current = null;
      }
      refresh();
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [control, refresh]);

  const steps = chapters.length > 1;
  const { duration, playing } = control;
  const time = control.time;
  const i = steps ? slideAt(chapters, time) : 0;
  const slide = chapters[i];
  const last = chapters.length - 1;
  const waiting =
    steps &&
    !playing &&
    i < last &&
    !!slide &&
    atEndOf(time, slide.start, slide.end);

  const play = (from?: number) => {
    if (from !== undefined) control.time = from;
    // at the end of the film (or of its last slide), from the start again
    const final = steps ? chapters[last] : undefined;
    if (atEndOf(control.time, final?.start ?? 0, final?.end ?? duration))
      control.time = chapters[0]?.start ?? 0;
    stopAt.current = steps
      ? (chapters[slideAt(chapters, control.time)]?.end ?? null)
      : null;
    control.play(stopAt.current ?? undefined);
    refresh();
  };
  // a slide played from its start; a still one shown, stopped on its frame
  const go = (k: number) => {
    const c = chapters[k];
    if (!c) return;
    if (!isStill(c.start, c.end)) {
      play(c.start);
      return;
    }
    if (control.playing) control.pause();
    stopAt.current = null;
    // inside it even when it has no length (a section with no frames after)
    control.time = Math.max(c.start, c.end - 0.001);
    refresh();
  };
  // Replaying or seeking a single still would only clear the viewer's work.
  const staticFilm = !steps && (singleFrame || duration === 0);
  const toggle = () => {
    if (staticFilm) return;
    if (control.playing) {
      control.pause();
      refresh();
    } else if (waiting) go(i + 1);
    else play();
  };
  // the previous slide's first frame, stopped (Epo 2026-12-01)
  const prev = () => {
    const c = chapters[i - 1];
    if (!c) return;
    if (isStill(c.start, c.end)) {
      go(i - 1);
      return;
    }
    if (control.playing) control.pause();
    stopAt.current = null;
    control.time = c.start;
    refresh();
  };
  const fullScreen = () => {
    if (document.fullscreenElement === root.current) document.exitFullscreen();
    else root.current?.requestFullscreen?.().catch(() => undefined);
  };
  if (toggleRef) toggleRef.current = toggle;

  const seekTo = (event: React.PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.min(
      1,
      Math.max(0, (event.clientX - rect.left) / rect.width)
    );
    const c = chapters[seeking.current?.slide ?? i];
    control.time =
      steps && c
        ? c.start + x * (c.end - c.start) * 0.999
        : x * duration * 0.999;
    refresh();
  };

  const shown = drawn && !drawn.playing ? drawn.shown() : [];
  // a tagged object with a target: asked for under the bar while stopped
  const task = shown.find((o) => o.target);

  const [availW, availH] = full
    ? [window.innerWidth, window.innerHeight]
    : (space ?? [0, 0]);
  // full screen gives a slide's film the usual bar under it
  const overlay = fit === 'overlay' && !full;
  const canWide =
    !hideControls &&
    steps &&
    fit !== 'width' &&
    fit !== 'overlay' &&
    availW >= WIDE;
  const wide = canWide && (full ? fullList : !listHidden);
  const showList = (shown: boolean) =>
    full ? setFullList(shown) : setListHidden(!shown);
  let filmW = availW - (wide ? SIDE : 0);
  if (overlay) filmW = Math.min(filmW, availH * aspect);
  else if (fit !== 'width' || full)
    filmW = Math.min(filmW, (availH - (hideControls ? 0 : BAR)) * aspect);
  filmW = Math.max(0, Math.floor(filmW));
  const narrow = overlay || filmW <= NARROW;
  // Until the first resize observation, keep the reserved single row.
  const compact = fit === 'width' && !full && !!space && filmW < 270;
  // A slide's clock and seek bar both start at its first frame.
  const elapsed = steps && slide ? time - slide.start : time;
  const length = steps && slide ? slide.end - slide.start : duration;

  // Keep the track's space when moving between timed and still slides.
  const still =
    staticFilm || (steps && !!slide && isStill(slide.start, slide.end));

  const more: MenuItem[] = [
    ...(captions.length > 0
      ? [
          {
            checked: captionsOn,
            closeOnSelect: false,
            icon: 'closedCaption' as const,
            label: m.film_captions(),
            onClick: () => setCaptionsOn((on) => !on),
            switch: true,
          },
        ]
      : []),
    ...(drawn && !transparent
      ? [
          {
            checked: !drawn.theme,
            heading: m.film_theme(),
            label: m.film_theme_dark(),
            onClick: () => {
              drawn.theme = false;
              onTheme?.(false);
              refresh();
            },
            // a line only under the captions switch, never atop the menu
            separated: captions.length > 0,
          },
          {
            checked: drawn.theme,
            label: m.film_theme_light(),
            onClick: () => {
              drawn.theme = true;
              onTheme?.(true);
              refresh();
            },
          },
        ]
      : []),
    ...(steps
      ? [
          {
            icon: 'refresh' as const,
            label: m.film_replay_slide(),
            onClick: () => go(i),
            separated: true,
          },
        ]
      : []),
  ];

  if (onSettings && !full)
    more.push({
      icon: 'settings',
      label: m.film_embed_settings(),
      onClick: onSettings,
      separated: more.length > 0,
    });

  const cue = drawn && !drawn.playing && !drawn.touched && !drawn.grabbing;
  // a drawn film's sliders for this slide, once it has stopped at its end:
  // the frame the live objects were made for
  const atEnd =
    !playing &&
    (steps && slide
      ? atEndOf(time, slide.start, slide.end)
      : atEndOf(time, 0, duration));
  // full at a slide's end, where a drawn film holds a frame before it
  const fraction = atEnd
    ? 1
    : Math.min(1, Math.max(0, elapsed / Math.max(1e-6, length)));
  const progress = `${fraction * 100}%`;
  const position = clock(atEnd ? length : Math.max(0, elapsed));
  const values = drawn?.sliderValues ?? [];
  const sliders = atEnd
    ? (drawn?.sliders ?? []).flatMap((s, k) =>
        // one without a section is the film's last slide's (a film without
        // slides is its one), the one frame its value describes
        (s.section ?? Math.max(0, last)) === i
          ? [{ k, s, value: values[k] ?? s.value }]
          : []
      )
    : [];
  const caption = captionsOn
    ? captions.find((c) => time >= c.start && time < c.end)
    : undefined;
  const said =
    verdict && verdict.id === task?.id && verdict.version === drawn?.version
      ? verdict
      : null;
  // tagged 3D objects that turn: X, Y and Z turn the first a quarter
  const turner = drawn?.is3d ? shown.find((o) => o.rotate) : undefined;

  // the progress line, the bar and a task's Check: under the film, or over
  // its bottom (a slide's film)
  const controls = !hideControls && (
    <>
      <div
        // Inset the hit area with the track, so the knob stays inside the
        // player at either end. The bar and track together occupy BAR px.
        aria-label={steps && slide ? slide.title : name}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={Math.round(fraction * 100)}
        aria-valuetext={position}
        className={cn(
          'group/seek relative z-1 mx-3 -mt-1.5 -mb-1.5 h-6 shrink-0 cursor-pointer touch-none',
          overlay && 'mx-1.5',
          full && 'mx-5',
          still && 'invisible'
        )}
        onPointerCancel={() => {
          seeking.current = null;
          refresh();
        }}
        onPointerDown={(event) => {
          seeking.current = { resume: control.playing, slide: i };
          control.pause();
          event.currentTarget.setPointerCapture(event.pointerId);
          seekTo(event);
        }}
        onPointerMove={(event) => {
          if (seeking.current) seekTo(event);
        }}
        onPointerUp={() => {
          const resume = seeking.current?.resume;
          seeking.current = null;
          if (resume) play();
          else refresh();
        }}
        role="slider"
        tabIndex={-1}
      >
        <span
          className={cn(
            'absolute inset-x-0 top-3 h-1 rounded-full bg-fg/15 group-hover/seek:top-2.75 group-hover/seek:h-1.5',
            overlay && 'bg-white/30'
          )}
        />
        <span
          className="absolute top-3 left-0 h-1 rounded-full bg-action-accent group-hover/seek:top-2.75 group-hover/seek:h-1.5"
          style={{ width: progress }}
        />
        <span
          className={cn(
            'pointer-events-none absolute top-3.5 -mt-1.5 -ml-1.5 size-3 rounded-full bg-action-accent shadow-[0_0_0_2px_var(--color-surface)] transition-transform group-hover/seek:scale-110',
            overlay && 'shadow-none'
          )}
          style={{ left: progress }}
        />
      </div>
      <div
        className={cn(
          'flex h-10.5 min-w-0 shrink-0 items-center gap-1 px-2',
          narrow && 'gap-0.5 px-1.5',
          compact &&
            'h-auto flex-wrap justify-center gap-0 px-0 py-1 [&_button]:shrink-0',
          overlay &&
            'h-7 px-0 [&_button:hover]:bg-white/16 [&_button]:text-white',
          full && 'px-4'
        )}
      >
        {!staticFilm && (
          <IconButton
            className={cn(
              'size-9 p-0 text-link hover:bg-action-accent/10 [&>svg]:size-5 [&>svg]:fill-current',
              narrow && 'size-8.5',
              overlay && 'size-7 [&>svg]:size-4.25'
            )}
            icon={playing ? 'pause' : 'play'}
            label={playing ? m.film_pause() : m.film_play()}
            onClick={toggle}
            variant="ghost-hover"
          />
        )}
        {!still && (!steps || !narrow) && (
          <span
            className={cn(
              'mr-1 flex items-baseline gap-1 whitespace-nowrap font-medium text-[0.8125rem]',
              overlay && 'text-xs'
            )}
          >
            {position}
            <span
              className={cn(
                'font-normal text-fg-muted',
                overlay && 'text-white/80'
              )}
            >
              / {clock(length)}
            </span>
          </span>
        )}
        {!still && (
          <Menu
            align="start"
            items={RATES.map((rate) => ({
              checked: control.rate === rate,
              label: `${rate}×`,
              onClick: () => {
                control.rate = rate;
                refresh();
              },
            }))}
            side="top"
            trigger={
              <Button
                aria-label={m.film_speed()}
                className={cn(
                  'h-8 gap-1 px-2 text-[0.8125rem]',
                  overlay && 'h-7 px-1.5 text-xs'
                )}
                iconRight={narrow ? undefined : 'chevronDown'}
                iconRightClassName="size-3.5 text-fg-muted"
                variant="ghost-hover"
              >
                {control.rate}×
              </Button>
            }
          />
        )}
        {more.length > 0 && (
          <Menu
            align="start"
            items={more}
            side="top"
            trigger={
              <IconButton
                className={cn(
                  'size-9 p-0 [&>svg]:size-5',
                  narrow && 'size-8.5',
                  overlay && 'size-7 [&>svg]:size-4.25'
                )}
                icon="moreHorizontal"
                label={m.film_more()}
                variant="ghost-hover"
              />
            }
          />
        )}
        <span
          className={cn(
            'min-w-0 flex-1 truncate text-center font-medium text-sm',
            compact && steps && filmW < 230 && 'basis-full'
          )}
        >
          {steps && !wide && !narrow && slide?.title}
        </span>
        {steps && (
          <>
            {wide || canWide ? (
              <span className="whitespace-nowrap px-1.5 font-medium text-[0.8125rem] text-fg-secondary">
                {m.film_slide_of({ count: chapters.length, n: i + 1 })}
              </span>
            ) : (
              <Menu
                align="end"
                items={chapters.map((c, k) => ({
                  checked: k === i,
                  label: `${k + 1}. ${c.title}`,
                  onClick: () => go(k),
                }))}
                side="top"
                trigger={
                  <Button
                    aria-label={m.film_slides()}
                    className={cn(
                      'h-8 gap-1 px-2 text-[0.8125rem]',
                      overlay && 'h-7 px-1.5 text-xs'
                    )}
                    iconRight={compact ? undefined : 'chevronDown'}
                    iconRightClassName="size-3.5"
                    variant="ghost-hover"
                  >
                    {i + 1}/{chapters.length}
                  </Button>
                }
              />
            )}
            {canWide && !wide && (
              <IconButton
                className={cn(
                  'size-9 p-0 [&>svg]:size-5',
                  narrow && 'size-8.5',
                  overlay && 'size-7 [&>svg]:size-4.25'
                )}
                icon="list"
                label={m.film_show_slides()}
                onClick={() => showList(true)}
                variant="ghost-hover"
              />
            )}
            <IconButton
              className={cn(
                'size-9 p-0 [&>svg]:size-5',
                narrow && 'size-8.5',
                overlay && 'size-7 [&>svg]:size-4.25'
              )}
              disabled={i === 0}
              icon="navigationBack"
              label={m.film_previous_slide()}
              onClick={prev}
              variant="ghost-hover"
            />
            <IconButton
              className={cn(
                'size-9 p-0 [&>svg]:size-5',
                narrow && 'size-8.5',
                overlay && 'size-7 [&>svg]:size-4.25'
              )}
              disabled={i >= last}
              icon="navigationForward"
              label={m.film_next()}
              onClick={() => go(i + 1)}
              variant="ghost-hover"
            />
          </>
        )}
        {/* far right (Epo 2026-12-01) */}
        <IconButton
          className={cn(
            'size-9 p-0 [&>svg]:size-4.75',
            narrow && 'size-8.5',
            overlay && 'size-7 [&>svg]:size-4'
          )}
          icon={full ? 'minimize' : 'maximize'}
          label={full ? m.film_exit_full_screen() : m.film_full_screen()}
          onClick={fullScreen}
          variant="ghost-hover"
        />
      </div>
    </>
  );
  const check = task && (
    <div className="flex min-w-0 items-center gap-2.5 pt-3">
      <span
        className={cn(
          'min-w-0 flex-1 truncate',
          said?.hit && 'font-semibold text-tint-success-fg',
          said && !said.hit && 'font-semibold text-tint-warning-fg'
        )}
      >
        {said
          ? said.hit
            ? m.film_correct()
            : m.film_not_yet({ distance: said.distance.toFixed(1) })
          : task.label}
      </span>
      <Button
        onClick={() => {
          const result = drawn?.check(task.id);
          if (result && drawn)
            setVerdict({
              ...result,
              id: task.id,
              version: drawn.version,
            });
        }}
        size="sm"
        variant="outline"
      >
        {m.film_check()}
      </Button>
    </div>
  );

  return (
    <div
      className={cn(
        'flex min-w-0 text-fg',
        !overlay &&
          (!transparent || full) &&
          'bg-surface frosted:bg-(--frost-fill)',
        full && 'h-full w-full frosted:bg-surface'
      )}
      ref={root}
      style={space || full ? undefined : { width: '100%' }}
    >
      <div
        className={cn('flex min-w-0 flex-col', full && 'min-h-0 flex-1')}
        style={
          full
            ? undefined
            : space && fit !== 'width'
              ? { width: filmW }
              : { width: '100%' }
        }
      >
        {/* full screen: the film centred on black down to the bar, no gaps */}
        <div
          className={cn(
            full && 'flex min-h-0 flex-1 items-center justify-center',
            full && !transparent && 'bg-black'
          )}
          // its own size, for the film's width below: whatever sits under it
          style={full ? { containerType: 'size' } : undefined}
        >
          <div
            aria-label={name}
            className={cn(
              'relative overflow-hidden outline-none',
              !transparent && 'bg-black'
            )}
            onKeyDown={(event) => {
              // its buttons (Reset, X/Y/Z) take their own keys
              if (event.target !== event.currentTarget) return;
              const key = event.key;
              // Tab picks a tagged object of a stopped drawn film, past the
              // last it leaves the film; the one picked takes the keys
              const held =
                drawn && !playing
                  ? key === 'Tab'
                    ? drawn.select(event.shiftKey ? -1 : 1)
                    : drawn.key(key, event.shiftKey)
                  : false;
              if (held) {
                event.preventDefault();
                refresh();
                return;
              }
              if (key === 'Tab' || staticFilm) return;
              if (key === ' ' || key === 'k') toggle();
              else if (key === 'ArrowRight' && steps) go(Math.min(last, i + 1));
              else if (key === 'ArrowRight')
                control.time = Math.min(duration, time + 5);
              else if (key === 'ArrowLeft' && steps) prev();
              else if (key === 'ArrowLeft')
                control.time = Math.max(0, time - 5);
              else return;
              event.preventDefault();
              refresh();
            }}
            ref={onClose ? focusOnOpen : undefined}
            role="application"
            style={
              full
                ? {
                    aspectRatio: aspect,
                    width: `min(100cqw, calc(100cqh * ${aspect}))`,
                  }
                : { aspectRatio: aspect }
            }
            // biome-ignore lint/a11y/noNoninteractiveTabindex: the film takes its keys (space, arrows) once focused
            tabIndex={0}
          >
            {children}
            {cue &&
              shown.map(({ box, id }) => (
                <span
                  className="pointer-events-none absolute rounded-full border border-action-accent motion-safe:animate-[film-halo_3s_ease-in-out_infinite]"
                  key={id}
                  style={{
                    height: box[3] - box[1] + 16,
                    left: box[0] - 8,
                    top: box[1] - 8,
                    width: box[2] - box[0] + 16,
                  }}
                />
              ))}
            {shown
              .filter((o) => o.id === drawn?.selected)
              .map(({ box, id }) => (
                <span
                  className="pointer-events-none absolute rounded-md ring-2 ring-action-accent"
                  key={id}
                  style={{
                    height: box[3] - box[1] + 12,
                    left: box[0] - 6,
                    top: box[1] - 6,
                    width: box[2] - box[0] + 12,
                  }}
                />
              ))}
            <span aria-live="polite" className="sr-only">
              {shown.find((o) => o.id === drawn?.selected)?.label}
            </span>
            {sliders.length > 0 &&
              ((slidersOpen ?? !narrow) ? (
                <div
                  className={cn(
                    'absolute bottom-3 left-3 grid max-h-[calc(100%-1.5rem)] w-[min(320px,48%)] grid-cols-[minmax(0,max-content)_minmax(3rem,1fr)_auto_auto] items-center gap-x-3 overflow-y-auto rounded-(--radius-toolbar) border border-overlay-line bg-overlay/95 py-1 pr-1 pl-3.5 text-fg text-sm shadow-card backdrop-blur-sm',
                    narrow &&
                      'bottom-2 left-2 w-[min(18rem,calc(100%-1rem))] gap-x-2.5 pl-3',
                    overlay && 'bottom-15 max-h-[calc(100%-4.5rem)]'
                  )}
                >
                  {sliders.map(({ k, s, value }, row) => (
                    <Fragment key={s.name}>
                      <label className="contents">
                        <span
                          className={cn(
                            'max-w-24 truncate font-semibold',
                            narrow && 'max-w-14'
                          )}
                        >
                          {s.label}
                        </span>
                        <input
                          aria-label={s.label}
                          className="film-slider h-8 min-w-0 cursor-pointer rounded-button accent-action-accent focus-visible:outline-2 focus-visible:outline-action-accent"
                          max={s.max}
                          min={s.min}
                          onChange={(event) => {
                            drawn?.slide(
                              k,
                              settle(s, Number(event.target.value))
                            );
                            refresh();
                          }}
                          onKeyDown={(event) => {
                            const next = SLIDER_KEYS[event.key]?.(s, value);
                            if (next === undefined) return;
                            event.preventDefault();
                            drawn?.slide(k, settle(s, next));
                            refresh();
                          }}
                          step="any"
                          style={
                            {
                              '--film-fill': `${(100 * (value - s.min)) / (s.max - s.min)}%`,
                            } as CSSProperties
                          }
                          type="range"
                          value={value}
                        />
                        {/* even figures so the value holds still as it changes
                        (tabular-nums allowed here, Epo 2026-12-01) */}
                        <span className="text-right font-semibold text-link tabular-nums">
                          {value.toFixed(s.digits)}
                        </span>
                      </label>
                      {row === 0 ? (
                        <IconButton
                          className="size-7 p-0 text-fg-muted hover:bg-overlay-hover hover:text-fg"
                          icon="chevronDown"
                          label={m.film_hide_sliders()}
                          onClick={() => setSlidersOpen(false)}
                          variant="ghost"
                        />
                      ) : (
                        <span />
                      )}
                    </Fragment>
                  ))}
                </div>
              ) : (
                <Button
                  className={cn(
                    'absolute bottom-3 left-3 h-8 rounded-(--radius-toolbar) border border-overlay-line bg-overlay/95 px-2.5 text-[0.8rem] text-fg shadow-chip backdrop-blur-sm hover:bg-overlay-hover',
                    narrow && 'bottom-2 left-2',
                    overlay && 'bottom-15'
                  )}
                  iconRight="chevronUp"
                  iconRightClassName="size-3.5 text-fg-muted"
                  onClick={() => setSlidersOpen(true)}
                  size="sm"
                  variant="surface"
                >
                  {m.film_show_sliders()}
                </Button>
              ))}
            {caption && (
              <span
                className={cn(
                  'pointer-events-none absolute bottom-3.5 left-1/2 max-w-[86%] -translate-x-1/2 rounded-sm bg-black/72 px-2.5 py-1.25 text-center font-semibold text-[0.95rem] text-white leading-snug',
                  narrow && 'bottom-2 text-[0.8rem]',
                  overlay && 'bottom-15',
                  // the sliders' panel holds the bottom: captions go on top
                  sliders.length > 0 && 'top-3 bottom-auto'
                )}
              >
                {caption.title}
              </span>
            )}
            <div
              className={cn(
                'absolute top-2.5 right-2.5 flex gap-1.5',
                onClose && 'top-1.5 right-1.5'
              )}
            >
              {!hideControls &&
                turner &&
                (['X', 'Y', 'Z'] as const).map((axis, k) => (
                  <Button
                    aria-label={m.film_turn_axis({ axis })}
                    className={cn(
                      'h-7.5 px-2.5 text-[0.8rem]',
                      drawn?.theme
                        ? 'bg-black/8 text-fg hover:bg-black/14'
                        : 'bg-white/16 text-white hover:bg-white/24'
                    )}
                    key={axis}
                    onClick={() => {
                      drawn?.quarter(turner.id, k as 0 | 1 | 2);
                      refresh();
                    }}
                    size="sm"
                    variant="ghost"
                  >
                    {axis}
                  </Button>
                ))}
              {!hideControls && drawn?.moved && (
                <Button
                  className="h-7.5 px-2.5 text-[0.8rem]"
                  iconLeft="refresh"
                  onClick={() => {
                    drawn.reset();
                    refresh();
                  }}
                  size="sm"
                  variant="surface"
                >
                  {m.film_reset()}
                </Button>
              )}
              {onClose && (
                <IconButton
                  className="size-6.5 bg-black/55 p-0 text-white hover:bg-black/70 [&>svg]:size-4"
                  icon="x"
                  label={m.film_close()}
                  onClick={onClose}
                  variant="ghost"
                />
              )}
            </div>
            {overlay && (
              <div className="absolute inset-x-0 bottom-0 bg-linear-to-b from-transparent to-black/72 px-1.5 pt-4.5 pb-1 text-white">
                {controls}
                {check}
              </div>
            )}
          </div>
        </div>
        {!overlay && controls}
        {!overlay && check}
      </div>
      {wide && (
        <aside
          className="flex min-h-0 shrink-0 flex-col border-divider border-l"
          style={{ width: SIDE }}
        >
          <div className="flex h-11 shrink-0 items-center gap-2 border-divider border-b pr-1.5 pl-4 font-semibold text-sm">
            {m.film_slides()}
            <span className="font-medium text-fg-muted text-xs">
              {chapters.length}
            </span>
            <IconButton
              className="ml-auto size-8 p-0 text-fg-muted hover:text-fg [&>svg]:size-4.5"
              icon="panelRight"
              label={m.film_hide_slides()}
              onClick={() => showList(false)}
              variant="ghost-hover"
            />
          </div>
          <div className="relative h-0 flex-1 overflow-y-auto p-1.5">
            {chapters.map((c, k) => (
              <button
                aria-current={k === i ? 'step' : undefined}
                className={cn(
                  'flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-button px-2 py-1.5 text-left text-fg-secondary text-sm hover:bg-surface-hover-bg',
                  k === i &&
                    'bg-action-accent/12 font-semibold text-link hover:bg-action-accent/16'
                )}
                key={c.start}
                onClick={() => go(k)}
                ref={k === i ? revealSlide : undefined}
                type="button"
              >
                <span
                  className={cn(
                    'w-5 shrink-0 text-center font-medium text-fg-muted text-xs',
                    k === i && 'text-link'
                  )}
                >
                  {k + 1}
                </span>
                <span className="min-w-0 flex-1 break-words leading-snug">
                  {c.title}
                </span>
                {!isStill(c.start, c.end) && (
                  <span className="font-normal text-fg-muted text-xs">
                    {clock(c.end - c.start)}
                  </span>
                )}
              </button>
            ))}
          </div>
        </aside>
      )}
    </div>
  );
}
