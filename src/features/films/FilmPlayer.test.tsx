import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { FilmPlayer } from './FilmPlayer';

it('keeps a one-frame embed in place when the viewer clicks the background', () => {
  // Both seeking and playing release the poses and slider values.
  const toggle = { current: null as (() => void) | null };
  const control = {
    duration: 1 / 30,
    pause: vi.fn(),
    play: vi.fn(),
    playing: false,
    rate: 1,
    time: 0.01,
  };
  renderToStaticMarkup(
    <FilmPlayer
      aspect={16 / 9}
      captions={[]}
      chapters={[]}
      control={control}
      fit="width"
      hideControls
      name="Interactive shape"
      singleFrame
      toggleRef={toggle}
    >
      <canvas />
    </FilmPlayer>
  );
  expect(toggle.current).toBeTypeOf('function');
  toggle.current?.();
  expect(control.time).toBe(0.01);
  expect(control.play).not.toHaveBeenCalled();
});
