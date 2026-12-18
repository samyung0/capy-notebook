import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { m } from '@/i18n';
import type { Chapter } from './control';
import { FilmPlayer } from './FilmPlayer';

function renderFilm({
  chapters = [],
  duration = 1 / 30,
  hideControls = false,
  singleFrame = false,
  time = 0,
}: {
  chapters?: Chapter[];
  duration?: number;
  hideControls?: boolean;
  singleFrame?: boolean;
  time?: number;
}) {
  const toggle = { current: null as (() => void) | null };
  const control = {
    duration,
    pause: vi.fn(),
    play: vi.fn(),
    playing: false,
    rate: 1,
    time,
  };
  const html = renderToStaticMarkup(
    <FilmPlayer
      aspect={16 / 9}
      captions={[]}
      chapters={chapters}
      control={control}
      fit="width"
      hideControls={hideControls}
      name="Interactive shape"
      singleFrame={singleFrame}
      toggleRef={toggle}
    >
      <canvas />
    </FilmPlayer>
  );
  return { control, html, toggle };
}

it.each([true, false])(
  'keeps the pose of a one-frame film with hideControls=%s',
  (hideControls) => {
    const { control, toggle } = renderFilm({
      hideControls,
      singleFrame: true,
      time: 0.01,
    });
    expect(toggle.current).toBeTypeOf('function');
    toggle.current?.();
    expect(control.time).toBe(0.01);
    expect(control.play).not.toHaveBeenCalled();
  }
);

const hiddenTrack = /class="[^"]*group\/seek[^"]*invisible/;

it('shows fullscreen without playback controls on standalone stills', () => {
  for (const film of [{ singleFrame: true }, { duration: 0 }]) {
    const { html } = renderFilm(film);
    expect(html).toMatch(hiddenTrack);
    expect(html).not.toContain('/ 0:00');
    expect(html).not.toContain(m.film_speed());
    expect(html).toContain(m.film_full_screen());
    expect(html).not.toContain(`aria-label="${m.film_play()}"`);
  }
});

it('keeps navigation on still slides and restores speed on timed slides', () => {
  const chapters = [
    { end: 0.03, start: 0, title: 'Shape' },
    { end: 5, start: 0.03, title: 'Rotation' },
  ];
  const still = renderFilm({ chapters, duration: 5 });
  expect(still.html).toMatch(hiddenTrack);
  expect(still.html).not.toContain(m.film_speed());
  expect(still.html).toContain(m.film_next());
  still.toggle.current?.();
  expect(still.control.play).toHaveBeenCalledWith(5);
  const timed = renderFilm({ chapters, duration: 5, time: 1 });
  expect(timed.html).toContain(m.film_speed());
});
