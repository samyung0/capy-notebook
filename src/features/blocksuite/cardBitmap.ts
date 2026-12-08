/**
 * Plane and formula cards drawn once into a bitmap, then copied on each frame
 * while nothing they show changes. BlockSuite draws every element in view at
 * every pan, zoom and drag frame; a plane card's grid, axes, labels and marks
 * and a formula's glyphs (through an invert filter on a dark board) were about
 * half of a card-heavy board's frame (UAT profile, 2026-12-08).
 *
 * A card is put in a bitmap only once it draws the same twice running (same
 * `key`, same device scale): a zoom changes the scale at every frame, and a
 * resize or an edit the key, and those keep drawing straight to the canvas as
 * before. Each board (its renderer) keeps its bitmaps within a pixel budget,
 * the least recently drawn let go first, never one drawn in this frame: a card
 * that doesn't fit then draws straight.
 */

/** One card's bitmap at most, in device pixels (8 MB); a bigger one draws
 * straight. */
const CARD_PIXELS_MAX = 2_000_000;
/** Board units kept round each card's box. */
const PAD = 4;
/** One board's bitmaps together (48 MB). */
export const BOARD_PIXELS_MAX = 12_000_000;

/** A card as the cache reads it: whether it is still on its board. */
export type Card = {
  readonly id: string;
  readonly surface: { getElementById(id: string): unknown };
};

type Kept = {
  canvas: HTMLCanvasElement;
  fonts: number;
  /** The frame it was last drawn in. */
  frame: unknown;
  key: readonly unknown[];
  /** Device pixels kept round the card's box. */
  pad: number;
  pixels: number;
  scale: number;
};
type Seen = { fonts: number; key: readonly unknown[]; scale: number };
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

const sameKey = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((value, i) => value === b[i]);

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

/** Copies the bitmap onto `ctx`, on whole device pixels where the card isn't
 * turned, so it stays as sharp as drawing it would. */
function copy(ctx: CanvasRenderingContext2D, kept: Kept) {
  const { canvas, pad, scale } = kept;
  const t = ctx.getTransform();
  if (t.b === 0 && t.c === 0)
    ctx.setTransform(t.a, 0, 0, t.d, Math.round(t.e), Math.round(t.f));
  ctx.drawImage(
    canvas,
    -pad / scale,
    -pad / scale,
    canvas.width / scale,
    canvas.height / scale
  );
}

/**
 * Draws a `w` by `h` card at `ctx`'s transform (the card's own frame, turned
 * if it is) with `draw`, or copies its bitmap when `key` and the scale match
 * the last one. `key` holds everything `draw` reads that can change, compared
 * by identity.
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
  const scale = Math.hypot(t.a, t.b);
  // Room for what is drawn past the box: a plane's edge, stroked one unit
  // wide on it, and a formula's italic overhang.
  const pad = Math.ceil(PAD * scale);
  const width = Math.ceil(w * scale) + 2 * pad;
  const height = Math.ceil(h * scale) + 2 * pad;
  const pixels = width * height;
  if (!(pixels > 0 && pixels <= CARD_PIXELS_MAX)) {
    draw(ctx);
    return;
  }
  const frame = frameNow();
  const board = boardAt(renderer, frame);
  const kept = board.kept.get(card);
  if (
    kept &&
    kept.scale === scale &&
    kept.fonts === fonts &&
    sameKey(kept.key, key)
  ) {
    // Most recently drawn last.
    board.kept.delete(card);
    board.kept.set(card, kept);
    kept.frame = frame;
    copy(ctx, kept);
    return;
  }
  const seen = board.seen.get(card);
  if (
    !(
      seen &&
      seen.scale === scale &&
      seen.fonts === fonts &&
      sameKey(seen.key, key)
    )
  ) {
    board.seen.set(card, { fonts, key, scale });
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
  bitmap.setTransform(scale, 0, 0, scale, pad, pad);
  draw(bitmap);
  const next: Kept = { canvas, fonts, frame, key, pad, pixels, scale };
  board.kept.set(card, next);
  board.pixels += pixels;
  copy(ctx, next);
}
