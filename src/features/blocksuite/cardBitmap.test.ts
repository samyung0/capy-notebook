import { afterEach, expect, it, vi } from 'vitest';
import { BOARD_PIXELS_MAX, type Card, drawCard } from './cardBitmap';

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A canvas context at device scale 2, its card at a fractional offset, or
 * turned. */
function screen(turned = false) {
  return {
    drawImage: vi.fn(),
    getTransform: () =>
      turned
        ? { a: 1.9, b: 0.6, c: -0.6, d: 1.9, e: 10.4, f: 20.6 }
        : { a: 2, b: 0, c: 0, d: 2, e: 10.4, f: 20.6 },
    setTransform: vi.fn(),
  };
}

/** The bitmaps made, and the frame every draw is in until `frame.time` moves. */
function page() {
  const made: {
    context: { setTransform: ReturnType<typeof vi.fn> };
    width: number;
  }[] = [];
  const frame = { time: 0 };
  vi.stubGlobal('document', {
    createElement: () => {
      const context = { setTransform: vi.fn() };
      const canvas = {
        context,
        getContext: () => context,
        height: 0,
        width: 0,
      };
      made.push(canvas);
      return canvas;
    },
    timeline: {
      get currentTime() {
        return frame.time;
      },
    },
  });
  return { frame, made };
}

/** Cards on one board, each on it until `removed`. */
function cards(count: number) {
  const on = new Set<Card>();
  const surface = {
    getElementById: (id: string) => [...on].find((card) => card.id === id),
  };
  const all = Array.from({ length: count }, (_, i) => ({
    id: `card${i}`,
    surface,
  }));
  for (const card of all) on.add(card);
  return { all, removed: (card: Card) => on.delete(card) };
}

const drawAt =
  (renderer: object, ctx: ReturnType<typeof screen>, w: number, h: number) =>
  (card: Card, key: unknown[], draw: () => void) =>
    drawCard(
      renderer,
      card,
      ctx as unknown as CanvasRenderingContext2D,
      w,
      h,
      key,
      draw
    );

it('draws a card straight until it draws the same twice, then copies its bitmap', () => {
  const { made } = page();
  const ctx = screen();
  const draw = vi.fn();
  const [card] = cards(1).all;
  const at = drawAt({}, ctx, 100, 50);

  at(card, ['a'], draw);
  expect(draw).toHaveBeenLastCalledWith(ctx);
  at(card, ['a'], draw);
  expect(draw).toHaveBeenLastCalledWith(made[0].context);
  // Drawn at the place's fraction of a pixel (in 64ths: 10.40625, 20.59375),
  // 8 pixels in, and copied 1:1 onto the whole pixel the place is in.
  expect(made[0].width).toBe(217);
  expect(made[0].context.setTransform).toHaveBeenLastCalledWith(
    2,
    0,
    0,
    2,
    8.406_25,
    8.593_75
  );
  expect(ctx.setTransform).toHaveBeenLastCalledWith(1, 0, 0, 1, 2, 12);
  expect(ctx.drawImage).toHaveBeenLastCalledWith(made[0], 0, 0);
  at(card, ['a'], draw);
  expect(draw).toHaveBeenCalledTimes(2);
  expect(ctx.drawImage).toHaveBeenCalledTimes(2);

  at(card, ['b'], draw);
  expect(draw).toHaveBeenLastCalledWith(ctx);
  expect(ctx.drawImage).toHaveBeenCalledTimes(2);
});

it('draws a turned card straight each time', () => {
  page();
  const ctx = screen(true);
  const draw = vi.fn();
  const [card] = cards(1).all;
  const at = drawAt({}, ctx, 100, 50);
  for (let i = 0; i < 3; i++) at(card, ['a'], draw);
  expect(draw).toHaveBeenCalledTimes(3);
  expect(ctx.drawImage).not.toHaveBeenCalled();
});

it("keeps the bitmaps drawn in this frame, and draws a card past the board's budget straight", () => {
  const { frame } = page();
  const ctx = screen();
  // 1,397 by 1,397 device pixels each: the seventh is past the budget.
  const per = 1397 * 1397;
  const fit = Math.floor(BOARD_PIXELS_MAX / per);
  const { all } = cards(fit + 1);
  const draws = all.map(() => vi.fn());
  const at = drawAt({}, ctx, 690, 690);
  const frameOfAll = () => {
    for (const [i, card] of all.entries()) at(card, ['a'], draws[i]);
  };

  frameOfAll();
  frameOfAll();
  frame.time = 16;
  frameOfAll();
  // Each kept card drew straight, then into its bitmap, and was copied since.
  for (const draw of draws.slice(0, fit)) expect(draw).toHaveBeenCalledTimes(2);
  expect(draws[fit]).toHaveBeenCalledTimes(3);
  expect(draws[fit]).toHaveBeenLastCalledWith(ctx);
});

it("lets a deleted card's bitmap go at the next frame", () => {
  const { frame, made } = page();
  const ctx = screen();
  const { all, removed } = cards(1);
  const at = drawAt({}, ctx, 100, 50);
  at(all[0], ['a'], vi.fn());
  at(all[0], ['a'], vi.fn());
  expect(made[0].width).toBe(217);

  removed(all[0]);
  frame.time = 16;
  at(cards(1).all[0], ['a'], vi.fn());
  expect(made[0].width).toBe(0);
});
