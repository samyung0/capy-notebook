import * as Y from 'yjs';
import { BOARD_CATALOG } from '@/api/board.generated';
import { loadKatex } from '@/features/graph/formula';
import { formulaOptions } from '@/features/graph/katexOptions';
import { m } from '@/i18n';
import { DRAWABLE } from './boardCharacters.generated';

/* A board the server may draw (Epo 2026-12-11, todo-canvas-picture-renderer.md
 * §12): a question's canvas or a drawn sample answer, both teachers', never a
 * student's answer or a workspace canvas. Every rule such a board obeys, and
 * what each refusal says, is here, read from the board catalog's rows as
 * collab's twin (`notes::server_drawn`'s table, `board_agent::server_drawn`)
 * reads them for agents' writes:
 * the characters its picture draws, formulas KaTeX reads and the pictures it
 * holds. The kinds it takes are the catalog's question board, which loading
 * any question board already keeps to (boardRules.ts `holds`). Done, the
 * formula card's and the plane's Save call it; the list card reads its rows. */

/** Whether the server may draw a board: the teacher's canvas of a question,
 * or a drawn sample answer, which publishing redraws (Epo 2026-12-11). */
export const isServerDrawn = ({
  canvas,
  sample,
}: {
  canvas: boolean;
  sample: boolean;
}) => canvas || sample;

type Row =
  | (typeof BOARD_CATALOG.elements)[number]
  | (typeof BOARD_CATALOG.blocks)[number];
const ROWS = new Map<string, Row>([
  ...BOARD_CATALOG.elements.map((row) => [row.type, row] as const),
  ...BOARD_CATALOG.blocks.map((row) => [row.flavour, row] as const),
]);

/** A kind's row: an element's type or a block's flavour. Every board's check
 * refuses a kind the catalog lacks before anything reads its row. */
const rowOf = (kind: string) => {
  const row = ROWS.get(kind);
  if (!row) throw new Error(`board catalog: no kind ${kind}`);
  return row;
};

/** How a workspace canvas's list card draws `kind` (its row's `card`). */
export const cardOf = (kind: string): Row['card'] => rowOf(kind).card;

/** The kinds that name a picture file by `sourceId` (their rows' `assets`):
 * `affine:image`. */
export const PICTURE_KINDS = [...ROWS].flatMap(([kind, row]) =>
  row.assets.file === 'picture' ? [kind] : []
);

/** The kinds each one of a board's PICTURES_MAX (their rows' `assets.counts`,
 * as collab counts them): `affine:image`, a film's card later. */
export const COUNTED_KINDS = [...ROWS].flatMap(([kind, row]) =>
  row.assets.counts ? [kind] : []
);

/* Characters. */

/** Whether a question's canvas may hold the code point `point`: a face of
 * the board's, or one of the server's that its picture falls back to, draws
 * it; right-to-left and complex scripts never (the table is
 * `collaboration-rs/crates/picture/scripts/fonts.py table`'s, as the
 * server's `picture::drawable`). */
export const drawable = (point: number) => {
  let lo = 0;
  let hi = DRAWABLE.length / 2;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (DRAWABLE[mid * 2 + 1] < point) lo = mid + 1;
    else hi = mid;
  }
  return lo < DRAWABLE.length / 2 && DRAWABLE[lo * 2] <= point;
};

/** The first character of `text` a canvas may not hold, or null. */
export const refusedIn = (text: string) => {
  for (const char of text) if (!drawable(char.codePointAt(0) ?? 0)) return char;
  return null;
};

/** The first character a record's stored values hold that a canvas may not
 * hold, or null: a text's characters (its formats left out, as the picture
 * draws none of them as text), each string, and what maps, arrays and plain
 * objects hold; a block's `sys:*` keys are BlockSuite's own. */
export const refusedValue = (value: unknown): string | null => {
  if (typeof value === 'string') return refusedIn(value);
  if (value instanceof Y.Text) return refusedIn(value.toString());
  if (value instanceof Y.Map) {
    for (const [key, held] of value.entries()) {
      if (key.startsWith('sys:')) continue;
      const char = refusedValue(held);
      if (char) return char;
    }
    return null;
  }
  const items =
    value instanceof Y.Array
      ? value.toArray()
      : Array.isArray(value)
        ? value
        : value && typeof value === 'object'
          ? Object.values(value)
          : [];
  for (const item of items) {
    const char = refusedValue(item);
    if (char) return char;
  }
  return null;
};

/** The toast naming a character its picture can't draw (Epo's wording). */
const characterRefusal = (char: string) =>
  m.drawing_board_character_refused({ char });

/* Formulas: a formula card's, a plane's and a note's inline formula alike,
 * their length in UTF-16 units as the server's picture counts it (Epo
 * 2026-12-11). */

const { LATEX_MAX } = BOARD_CATALOG.limits;

/** Why `latex` may not be kept for what it holds, or null: past LATEX_MAX, or
 * a character the server's picture can't draw (`characters`). */
const textRefusal = (latex: string, characters: boolean) => {
  if (latex.length > LATEX_MAX) return m.drawing_board_formula_too_long();
  const char = characters ? refusedIn(latex) : null;
  return char ? characterRefusal(char) : null;
};

/** Why a formula card's `latex` may not be kept, as the card says it, or
 * null: `textRefusal`, or what `read` refuses (the cards pass their
 * `drawing`, KaTeX laying it out with the board's options, its 32-level
 * nesting guard among it). An empty one reads, drawing nothing. */
export async function formulaRefusal(
  latex: string,
  {
    characters,
    read,
  }: {
    /** On a board the server may draw (`isServerDrawn`). */
    characters: boolean;
    read: (latex: string) => Promise<unknown>;
  }
) {
  const refusal = textRefusal(latex, characters);
  if (refusal) return refusal;
  try {
    await read(latex);
    return null;
  } catch {
    return m.drawing_board_formula_error();
  }
}

/** Why Done refuses a note's inline formula, the formula card's rule: KaTeX
 * reads it with the board's options. KaTeX loads outside the refusal, so a
 * chunk that fails to load fails Done instead of blaming the formula. */
async function inlineRefusal(latex: string) {
  const refusal = textRefusal(latex, true);
  if (refusal) return refusal;
  const katex = await loadKatex();
  try {
    katex.renderToString(latex, formulaOptions());
    return null;
  } catch {
    return m.drawing_board_formula_error();
  }
}

/* Pictures (Epo 2026-12-10, P8): every question board's rule, a student's
 * answer's too, since the server resolves each picture when it draws one.
 * Pictures and films count together, by the board's blocks (COUNTED_KINDS),
 * as collab counts an agent's: two blocks showing one file count twice (Epo
 * 2026-12-11). A question's check counts the files a canvas names
 * (validation.ts), as Go's save does. */

export const {
  BOARD_IMAGE_MAX: PICTURE_BYTES_MAX,
  BOARD_IMAGES_MAX: PICTURES_MAX,
} = BOARD_CATALOG.limits;

/** What a board past PICTURES_MAX says, at a paste, at Done and in a
 * question's check (validation.ts): on a board the server draws, pictures
 * and films together; on a student's answer, which never holds a film,
 * pictures (Epo 2026-12-11). */
export const tooManyPictures = (drawn: boolean) =>
  drawn
    ? m.drawing_pictures_and_films_too_many({ max: PICTURES_MAX })
    : m.drawing_pictures_too_many({ max: PICTURES_MAX });

/** Why a pasted picture can't land on `board` holding `held` picture blocks
 * (those still landing counted): a drawn sample takes none of its own (Epo
 * 2026-11-10), and a board at PICTURES_MAX none more. */
export const pictureAddRefusal = (
  held: number,
  board: { canvas: boolean; sample: boolean }
) =>
  board.sample
    ? m.drawing_sample_no_pictures()
    : held >= PICTURES_MAX
      ? tooManyPictures(isServerDrawn(board))
      : null;

/** Why Done refuses `board` holding `count` picture blocks: one opened from
 * an older draft may hold more than a paste allows. */
export const picturesRefusal = (
  count: number,
  board: { canvas: boolean; sample: boolean }
) => (count > PICTURES_MAX ? tooManyPictures(isServerDrawn(board)) : null);

/* The whole board. */

/** One thing on a board its author drew (not the question's parts on an
 * answer or a sample): an element's Y map, or a block's with every block
 * under it, and the inline formulas those hold. */
export type BoardItem = {
  formulas: readonly string[];
  id: string;
  values: readonly unknown[];
};

/** A board's own items as Done checks them (`refused()` on the board): each
 * canvas element by its Y map, then each block (a note, a picture) with every
 * block under it in `blocks` (the doc's `blocks` map: a note's paragraphs),
 * and the inline formulas `formulas` finds in those (boardLatex.ts
 * `inlineFormulas`). */
export function boardItems(
  own: {
    blocks: readonly { id: string }[];
    elements: readonly { id: string; yMap: unknown }[];
  },
  blocks: Y.Map<unknown>,
  formulas: (value: unknown) => readonly string[]
): BoardItem[] {
  const tree = (id: string): unknown[] => {
    const block = blocks.get(id);
    if (!(block instanceof Y.Map)) return [];
    const children = block.get('sys:children');
    return [
      block,
      ...(children instanceof Y.Array
        ? children.toArray().flatMap((child) => tree(String(child)))
        : []),
    ];
  };
  return [
    ...own.elements.map(({ id, yMap }) => ({
      formulas: [],
      id,
      values: [yMap],
    })),
    ...own.blocks.map(({ id }) => {
      const values = tree(id);
      return { formulas: values.flatMap(formulas), id, values };
    }),
  ];
}

/** What a board the server may draw holds and may not, naming its item. */
export type Finding = { id: string; message: string };

/** Every finding on a board the server may draw, lazily, in the order Done
 * says the first: each item's characters, then each item's inline formulas
 * under the formula card's rule. A "pick an existing canvas" mode would read
 * them all and remove their items (plan §12). */
export async function* findings(
  items: readonly BoardItem[]
): AsyncGenerator<Finding> {
  for (const { id, values } of items) {
    const char = refusedValue(values);
    if (char) yield { id, message: characterRefusal(char) };
  }
  for (const { formulas, id } of items)
    for (const latex of formulas) {
      const message = await inlineRefusal(latex);
      if (message) yield { id, message };
    }
}

/** Why Done refuses the board: its first finding, or null. */
export async function refusal(items: readonly BoardItem[]) {
  for await (const { message } of findings(items)) return message;
  return null;
}
