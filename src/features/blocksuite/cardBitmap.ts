/**
 * Plane and formula cards drawn once into a bitmap, then copied on each frame
 * while nothing they show changes. BlockSuite draws every element in view at
 * every pan, zoom and drag frame; a plane card's grid, axes, labels and marks
 * and a formula's glyphs (through an invert filter on a dark board) were about
 * half of a card-heavy board's frame (UAT profile, 2026-12-08).
 *
 * A copy is the card's drawing pixel for pixel: the bitmap is drawn at the
 * card's scale and its place's fraction of a device pixel, and copied 1:1 onto
 * whole pixels. A turned card draws straight (a copy would be resampled), as
 * does a card past the size limits. Drawn straight and copied, a card must
 * look the same, or a region drawn again (local change 76) leaves a seam.
 *
 * A card is put in a bitmap only once it draws the same twice running (same
 * `key`, scale and fraction): a zoom changes the scale at every frame, and a
 * resize or an edit the key, and those keep drawing straight to the canvas as
 * before; a pan by whole pixels keeps the fraction. Each board (its renderer)
 * keeps its bitmaps within a pixel budget, the least recently drawn let go
 * first, never one drawn in this frame: a card that doesn't fit then draws
 * straight.
 */

/** One card's bitmap at most, in device pixels (8 MB); a bigger one draws
 * straight. */
const CARD_PIXELS_MAX = 2_000_000;
/** Board units kept round each card's box. */
const PAD = 4;
/** One board's bitmaps together (48 MB). */
export const BOARD_PIXELS_MAX = 12_000_000;
/** A place's fraction of a device pixel is kept in 64ths: a copy lands within
 * 1/128 px of the drawing, and float noise in a pan's place doesn't miss. */
const FRACTIONS = 64;

/** A card as the cache reads it: whether it is still on its board. */
export type Card = {
  readonly id: string;
  readonly surface: { getElementById(id: string): unknown };
};

/** How a card lands on the device's pixels: its scale, and the fraction of a
 * pixel its place is past a whole one. */
type Fit = { fx: number; fy: number; scale: number };
type Seen = Fit & { fonts: number; key: readonly unknown[] };
type Kept = Seen & {
  canvas: HTMLCanvasElement;
  /** The frame it was last drawn in. */
  frame: unknown;
  /** Device pixels kept round the card's box. */
  pad: number;
  pixels: number;
};
type Board = {
  frame: unknown;
  /** Least recently drawn first. */
  kept: Map<Card, Kept>;
  pixels: number;
  seen: WeakMap<Card, Seen>;
};

const boards = new WeakMap<object, Board>();

/** Bumped as a font finishes loading: a card drawn before it may hold the
 * fallback face. The board draws again then (`redrawOnFont`). */
let fonts = 0;
globalThis.document?.fonts?.addEventListener('loadingdone', () => {
  fonts += 1;
});

/** The same number for every draw in one frame. */
const frameNow = (): unknown => globalThis.document?.timeline?.currentTime;

const same = (a: Seen, fit: Fit, key: readonly unknown[]) =>
  a.scale === fit.scale &&
  a.fx === fit.fx &&
  a.fy === fit.fy &&
  a.fonts === fonts &&
  a.key.length === key.length &&
  a.key.every((value, i) => value === key[i]);

function release(board: Board, card: Card) {
  const kept = board.kept.get(card);
  if (!kept) return;
  board.kept.delete(card);
  board.pixels -= kept.pixels;
  // Frees the pixels now rather than at collection (Safari counts them).
  kept.canvas.width = 0;
  kept.canvas.height = 0;
}

/** The board for `renderer`; at each new frame its deleted cards' bitmaps go. */
function boardAt(renderer: object, frame: unknown) {
  let board = boards.get(renderer);
  if (!board) {
    board = { frame, kept: new Map(), pixels: 0, seen: new WeakMap() };
    boards.set(renderer, board);
  } else if (board.frame !== frame) {
    board.frame = frame;
    for (const card of [...board.kept.keys()])
      if (card.surface.getElementById(card.id) !== card) release(board, card);
  }
  return board;
}

/** Lets every bitmap of `renderer`'s board go, as the board unmounts. */
export function forgetBoard(renderer: object) {
  const board = boards.get(renderer);
  if (!board) return;
  for (const card of [...board.kept.keys()]) release(board, card);
  boards.delete(renderer);
}

/** Makes room for `pixels` more, letting go of the least recently drawn
 * bitmaps not drawn in this frame; false when those don't free enough. */
function makeRoom(board: Board, pixels: number, frame: unknown) {
  for (const [card, kept] of [...board.kept]) {
    if (board.pixels + pixels <= BOARD_PIXELS_MAX) break;
    if (kept.frame !== frame) release(board, card);
  }
  return board.pixels + pixels <= BOARD_PIXELS_MAX;
}

/** Copies the bitmap 1:1 onto the whole device pixel the card's place is in. */
function copy(ctx: CanvasRenderingContext2D, kept: Kept, x: number, y: number) {
  ctx.setTransform(1, 0, 0, 1, x - kept.pad, y - kept.pad);
  ctx.drawImage(kept.canvas, 0, 0);
}

/**
 * Draws a `w` by `h` card at `ctx`'s transform (the card's own frame) with
 * `draw`, or copies its bitmap when `key`, the scale and the place's fraction
 * of a pixel match the last one. `key` holds everything `draw` reads that can
 * change, compared by identity.
 */
export function drawCard(
  renderer: object,
  card: Card,
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  key: readonly unknown[],
  draw: (ctx: CanvasRenderingContext2D) => void
) {
  const t = ctx.getTransform();
  const scale = t.a;
  const pad = Math.ceil(PAD * scale);
  // Room for what is drawn past the box (a plane's edge, stroked one unit
  // wide on it, and a formula's italic overhang), and the fraction.
  const width = Math.ceil(w * scale) + 1 + 2 * pad;
  const height = Math.ceil(h * scale) + 1 + 2 * pad;
  const pixels = width * height;
  if (
    t.b !== 0 ||
    t.c !== 0 ||
    t.d !== scale ||
    !(pixels > 0 && pixels <= CARD_PIXELS_MAX)
  ) {
    draw(ctx);
    return;
  }
  const ex = Math.round(t.e * FRACTIONS) / FRACTIONS;
  const ey = Math.round(t.f * FRACTIONS) / FRACTIONS;
  const [x, y] = [Math.floor(ex), Math.floor(ey)];
  const fit: Fit = { fx: ex - x, fy: ey - y, scale };
  const frame = frameNow();
  const board = boardAt(renderer, frame);
  const kept = board.kept.get(card);
  if (kept && same(kept, fit, key)) {
    // Most recently drawn last.
    board.kept.delete(card);
    board.kept.set(card, kept);
    kept.frame = frame;
    copy(ctx, kept, x, y);
    return;
  }
  const seen = board.seen.get(card);
  if (!(seen && same(seen, fit, key))) {
    board.seen.set(card, { ...fit, fonts, key });
    draw(ctx);
    return;
  }

  const canvas = kept?.canvas ?? document.createElement('canvas');
  release(board, card);
  const bitmap = makeRoom(board, pixels, frame) && canvas.getContext('2d');
  if (!bitmap) {
    draw(ctx);
    return;
  }
  canvas.width = width;
  canvas.height = height;
  bitmap.setTransform(scale, 0, 0, scale, pad + fit.fx, pad + fit.fy);
  draw(bitmap);
  const next: Kept = { ...fit, canvas, fonts, frame, key, pad, pixels };
  board.kept.set(card, next);
  board.pixels += pixels;
  copy(ctx, next, x, y);
}
