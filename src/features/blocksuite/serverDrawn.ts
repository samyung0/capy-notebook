import * as Y from 'yjs';
import { BOARD_CATALOG } from '@/api/board.generated';
import { loadKatex } from '@/features/graph/formula';
import { formulaOptions } from '@/features/graph/katexOptions';
import { m } from '@/i18n';
import { DRAWABLE } from './boardCharacters.generated';
import { PICTURES_MAX, tooManyPictures } from './picturesMax';

/* A board the server may draw (Epo 2026-12-11, todo-canvas-picture-renderer.md
 * §12): a question's canvas or a drawn sample answer, both teachers', never a
 * student's answer or a workspace canvas. Every rule such a board obeys, and
 * what each refusal says, is here, read from the board catalog's rows as
 * collab's twin (`notes::server_drawn`'s table, `board_agent::server_drawn`)
 * reads them for agents' writes:
 * the characters its picture draws, formulas KaTeX reads and the pictures it
 * holds, and the numbers its records hold. The kinds it takes are the catalog's question board, which loading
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
 * as collab counts them): `affine:image`. */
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

/** The commands that define another, which KaTeX expands up to 500 times
 * each, as long as the formula (collab's `picture::bounds::DEFINING`). */
const DEFINING = new Set([
  'def',
  'gdef',
  'edef',
  'xdef',
  'global',
  'let',
  'futurelet',
  'newcommand',
  'renewcommand',
  'providecommand',
]);

/** The first command `latex` defines another with, or null. */
export const definedBy = (latex: string) => {
  for (const [, name] of latex.matchAll(/\\([A-Za-z]+|.)/g))
    if (DEFINING.has(name)) return `\\${name}`;
  return null;
};

/** Why `latex` may not be kept for what it holds, or null: past LATEX_MAX, or
 * on a board the server may draw (`characters`) a character its picture
 * can't draw or a command defining another (Epo 2026-12-12). */
const textRefusal = (latex: string, characters: boolean) => {
  if (latex.length > LATEX_MAX) return m.drawing_board_formula_too_long();
  if (!characters) return null;
  const char = refusedIn(latex);
  if (char) return characterRefusal(char);
  const command = definedBy(latex);
  return command ? m.drawing_board_formula_defines({ command }) : null;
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
  const refusal =
    textRefusal(latex, characters) ??
    (characters ? await codedRefusal(latex) : null);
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
  const refusal = textRefusal(latex, true) ?? (await codedRefusal(latex));
  if (refusal) return refusal;
  const katex = await loadKatex();
  try {
    katex.renderToString(latex, formulaOptions());
    return null;
  } catch {
    return m.drawing_board_formula_error();
  }
}

/** KaTeX, with the parse its build exports and its types leave out. */
type Katex = Awaited<ReturnType<typeof loadKatex>>;
type Parsing = {
  __parse: (
    latex: string,
    options: ReturnType<typeof formulaOptions>
  ) => unknown;
};

/** The characters KaTeX writes for `latex` on the side the picture lays out
 * (`picture` `kinds/formula`, katex-rs's parse, refusing there a character
 * the table lacks): the source's own and those written as codes, which the
 * source holds only as digits. A command's node names the command, and
 * `\html@mathml`'s MathML side is never drawn. Throws what the parse throws. */
export function writtenCharacters(katex: Katex, latex: string) {
  let written = '';
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!node || typeof node !== 'object') return;
    if ('type' in node && node.type === 'htmlmathml' && 'html' in node) {
      walk(node.html);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc') continue;
      if (key !== 'text') walk(value);
      else if (typeof value === 'string' && !value.startsWith('\\'))
        written += value;
    }
  };
  walk((katex as Katex & Parsing).__parse(latex, formulaOptions()));
  return written;
}

/** A character written as a code: `\char` (decimal, `'` octal, `"` hex, a
 * backquoted character) and `\@char`, which it expands to. No KaTeX built-in
 * writes one the table lacks (serverDrawn.test.ts), and a board the server
 * draws defines no command (`definedBy`), so only these can. */
const CODED = /\\@?char/;

/** The first character `latex` writes as a code that a canvas may not hold,
 * as its toast, or null; KaTeX loads only for a formula holding a code, and
 * one it can't parse is left to the rule reading it. */
async function codedRefusal(latex: string) {
  if (!CODED.test(latex)) return null;
  const katex = await loadKatex();
  let written: string;
  try {
    written = writtenCharacters(katex, latex);
  } catch {
    return null;
  }
  const char = refusedIn(written);
  return char ? characterRefusal(char) : null;
}

/* Pictures (Epo 2026-12-10, P8): every question board's rule, a student's
 * answer's too, since the server resolves each picture when it draws one.
 * Pictures count by the board's blocks (COUNTED_KINDS),
 * as collab counts an agent's: two blocks showing one file count twice (Epo
 * 2026-12-11). A question's check counts the files a canvas names
 * (validation.ts), as Go's save does; its count and words are picturesMax.ts's. */

export const {
  BOARD_IMAGE_MAX: PICTURE_BYTES_MAX,
  BOARD_IMAGES_BYTES_MAX: PICTURES_BYTES_MAX,
} = BOARD_CATALOG.limits;

// images() and imageFiles() each return one entry per source id, including
// the question's pictures. Missing files still count toward placements.
export function pictureBytesRefusal(
  images: ReadonlyArray<{ file?: Blob | null }>,
  adding = 0
) {
  const total = images.reduce(
    (sum, { file }) => sum + (file?.size ?? 0),
    adding
  );
  return total > PICTURES_BYTES_MAX
    ? m.drawing_pictures_too_large({ max: PICTURES_BYTES_MAX / (1 << 20) })
    : null;
}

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
      ? tooManyPictures()
      : null;

/** Why Done refuses a board holding `count` picture blocks: one opened from
 * an older draft may hold more than a paste allows. */
export const picturesRefusal = (count: number) =>
  count > PICTURES_MAX ? tooManyPictures() : null;

/* Numbers (Epo 2026-12-12): each kept to what the editor makes, the board
 * catalog's `ranges`, and every other within its overflow guard
 * (`NUMBER_MAX`; every canvas an agent writes keeps to both, collab's
 * `picture::bounds` reading the same table): what lets a small board make a
 * draw allocate gigabytes, run for minutes or panic. A note's blocks and
 * list numbers are kept only on a board the server draws. */

const LIMITS = BOARD_CATALOG.limits;
type Range = readonly [number, number];

const numberIn = (value: unknown) =>
  typeof value === 'number' ? value : undefined;

/** What a catalog range reads of a record's map (`boardcatalog.Range`): a
 * key's number (a block's under `prop:`) or one worked out from them, with
 * the editor's defaults; undefined when absent. */
function rangeValue(map: Y.Map<unknown>, prefix: string, what: string) {
  const at = (key: string) => map.get(prefix + key);
  const or = (key: string, fallback: number) => numberIn(at(key)) ?? fallback;
  const xywh = at('xywh');
  const box =
    typeof xywh === 'string' ? (JSON.parse(xywh) as number[]) : undefined;
  switch (what) {
    case 'xywh width':
      return box?.[2];
    case 'xywh height':
      return box?.[3];
    case 'rows': {
      const rows = at('elements');
      return rows instanceof Y.Map ? rows.size : undefined;
    }
    case 'axisMax ÷ axisStep':
      return or('axisMax', 10) / or('axisStep', 2);
    default:
      return numberIn(at(what));
  }
}

type CatalogRange = (typeof BOARD_CATALOG.ranges)[number];

/** The words the toast names a range by (Epo 2026-12-12), per range rather
 * than per key: a brush's lineWidth is a pen width, a highlighter's a
 * highlighter width. A range with no words throws. */
export function rangeName({ kinds, what }: CatalogRange) {
  switch (what) {
    case 'strokeWidth':
      return m.drawing_board_range_line_width();
    case 'lineWidth':
      return (kinds as readonly string[]).includes('highlighter')
        ? m.drawing_board_range_highlighter_width()
        : m.drawing_board_range_pen_width();
    case 'roughness':
      return m.drawing_board_range_roughness();
    case 'radius':
      return m.drawing_board_range_corner_radius();
    case 'ppu':
    case 'ppuY':
      return m.drawing_board_range_graph_zoom();
    case 'rows':
      return m.drawing_board_range_graph_rows();
    case 'axisMax ÷ axisStep':
      return m.drawing_board_range_chart_lines();
    case 'xywh width':
      return m.drawing_board_range_width();
    case 'xywh height':
      return m.drawing_board_range_height();
    default:
      throw new Error(`board catalog: no words for the range ${what}`);
  }
}

/** The first number of a record's map past the catalog's ranges, as [its
 * words, value, range], or null. */
function outside(record: Y.Map<unknown>): [string, number, Range] | null {
  const element = record.has('type');
  const kind = String(record.get(element ? 'type' : 'sys:flavour'));
  for (const range of BOARD_CATALOG.ranges) {
    const { kinds, max, min, what } = range;
    if (kinds.length && !(kinds as readonly string[]).includes(kind)) continue;
    const value = rangeValue(record, element ? '' : 'prop:', what);
    if (value !== undefined && !(value >= min && value <= max))
      return [rangeName(range), value, [min, max]];
  }
  return null;
}

const GUARD = LIMITS.NUMBER_MAX;
const PROP = /^prop:/;
/** A number past the guard: its key, its place in a box, its value. */
type PastGuard = [key: string, place: number | undefined, value: number];

const pastGuardIn = (
  values: readonly unknown[],
  key: string
): PastGuard | null => {
  for (const [place, value] of values.entries()) {
    const found = pastGuard(value, key);
    if (found) return found[1] === undefined ? [key, place, found[2]] : found;
  }
  return null;
};

/** The first number a stored value at `key` holds past the overflow guard:
 * a box's numbers, a stroke's points, every map and array within; a key's
 * `prop:` is dropped, BlockSuite's `sys:` keys and a block's bookkeeping
 * (`meta:`, a time in milliseconds) left out. */
function pastGuard(value: unknown, key = ''): PastGuard | null {
  if (typeof value === 'number')
    return Math.abs(value) <= GUARD ? null : [key, undefined, value];
  if (typeof value === 'string' && key === 'xywh')
    return pastGuardIn(JSON.parse(value) as number[], key);
  if (value instanceof Uint8Array && key === 'points') {
    // A 4-byte header, then 32-bit floats.
    const view = new DataView(value.buffer, value.byteOffset, value.length);
    const floats = Array.from({ length: (value.length - 4) >> 2 }, (_, n) =>
      view.getFloat32(4 + n * 4, true)
    );
    return pastGuardIn(floats, key);
  }
  if (value instanceof Y.Array) return pastGuardIn(value.toArray(), key);
  if (Array.isArray(value)) return pastGuardIn(value, key);
  const entries =
    value instanceof Y.Map
      ? [...value.entries()]
      : value && typeof value === 'object' && !(value instanceof Y.AbstractType)
        ? Object.entries(value)
        : [];
  for (const [stored, inner] of entries) {
    const name = stored.replace(PROP, '');
    if (name.startsWith('sys:') || name.startsWith('meta:')) continue;
    const found = pastGuard(inner, name);
    if (found) return found;
  }
  return null;
}

const POSITIONS = new Set(['x', 'y', 'x0', 'y0', 'center', 'coords', 'points']);

/** The words the toast names a number past the guard by, from its key's own
 * name: a range's words where one of `kind` reads it, else a width, height,
 * corner radius, position or size. */
function guardName(kind: string, [key, place]: PastGuard) {
  if (key === 'xywh')
    return place === 2
      ? m.drawing_board_range_width()
      : place === 3
        ? m.drawing_board_range_height()
        : m.drawing_board_range_position();
  const range = BOARD_CATALOG.ranges.find(
    ({ kinds, what }) =>
      what === key && (kinds as readonly string[]).includes(kind)
  );
  if (range) return rangeName(range);
  if (key === 'width') return m.drawing_board_range_width();
  if (key === 'height') return m.drawing_board_range_height();
  if (key === 'borderRadius') return m.drawing_board_range_corner_radius();
  return POSITIONS.has(key)
    ? m.drawing_board_range_position()
    : m.drawing_board_range_size();
}

/** The first number past the guard in `records` (a block and those under
 * it, or an element), as `outside` gives one. */
function guardOutside(
  records: readonly unknown[]
): [string, number, Range] | null {
  for (const record of records) {
    if (!(record instanceof Y.Map)) continue;
    const found = pastGuard(record);
    if (!found) continue;
    const kind = String(record.get('type') ?? record.get('sys:flavour'));
    return [guardName(kind, found), found[2], [-GUARD, GUARD]];
  }
  return null;
}

/** Why Done refuses one of a board's items for a number it holds past what
 * the editor makes (`outside`) or past the guard (`guardOutside`), or null;
 * a note also for a numbered item's stored order past LIST_ORDER_MAX,
 * which hold because the server draws the board. `blocks` are the block's
 * own map and those under it, as `boardItems` reads them. */
function boundRefusal(
  record: unknown,
  blocks: readonly unknown[] = []
): string | null {
  if (!(record instanceof Y.Map)) return null;
  let found = outside(record);
  for (const block of blocks) {
    const order = block instanceof Y.Map ? block.get('prop:order') : null;
    if (
      !found &&
      typeof order === 'number' &&
      !(order >= 0 && order <= LIMITS.LIST_ORDER_MAX)
    )
      found = [
        m.drawing_board_range_list_number(),
        order,
        [0, LIMITS.LIST_ORDER_MAX],
      ];
  }
  found ??= guardOutside(blocks.length ? blocks : [record]);
  if (!found) return null;
  const [what, value, [min, max]] = found;
  return m.drawing_board_number_refused({
    max: String(max),
    min: String(min),
    value: String(value),
    what,
  });
}

/* The whole board. */

/** One thing on a board its author drew (not the question's parts on an
 * answer or a sample): what its picture draws of an element's Y map, or of a
 * block's with every block under it, and the inline formulas those hold. */
export type BoardItem = {
  /** Why it holds a number past the editor's, or null (`boundRefusal`). */
  bound?: string | null;
  formulas: readonly string[];
  id: string;
  /** An element's LaTeX (a formula card's, a plane's formulas and rows),
   * whose characters written as codes the character rule reads. */
  latex?: readonly string[];
  values: readonly unknown[];
};

/** The strings `value` holds under a `latex` key, at any depth of its maps,
 * arrays and plain objects (a plane's keyed rows). */
const latexIn = (value: unknown): string[] => {
  const entries =
    value instanceof Y.Map
      ? [...value.entries()]
      : value instanceof Y.Array
        ? value.toArray().map((item) => ['', item] as const)
        : Array.isArray(value)
          ? value.map((item) => ['', item] as const)
          : value && Object.getPrototypeOf(value) === Object.prototype
            ? Object.entries(value)
            : [];
  return entries.flatMap(([key, held]) =>
    key === 'latex' && typeof held === 'string' ? [held] : latexIn(held)
  );
};

/** The keys of a canvas record whose text its picture never draws: a group's
 * title (a group draws nothing of its own; BlockSuite shows the title only
 * while it is selected) and a canvas picture's caption (Done's `blockImage`
 * draws none; a note's picture, under the note, does draw its caption). Each
 * is one question-board kind's (collab's `notes::server_drawn::UNDRAWN`). */
const UNDRAWN = new Set(['title', 'prop:caption']);

/** What the picture draws of a record on the canvas: its values, but for
 * BlockSuite's `sys:*` keys and UNDRAWN's. */
const drawnOf = (record: unknown) =>
  record instanceof Y.Map
    ? [...record.entries()].flatMap(([key, value]) =>
        key.startsWith('sys:') || UNDRAWN.has(key) ? [] : [value]
      )
    : record;

/** A board's own items as Done checks them (`refused()` on the board): each
 * canvas element by its Y map, then each block (a note, a picture) with every
 * block under it in `blocks` (the doc's `blocks` map: a note's paragraphs),
 * and the inline formulas `formulas` finds in those (boardLatex.ts
 * `inlineFormulas`); of the element and the block on the canvas, what its
 * picture draws (`drawnOf`). */
export function boardItems(
  own: {
    blocks: readonly { id: string }[];
    elements: readonly { id: string; yMap: unknown }[];
  },
  blocks: Y.Map<unknown>,
  formulas: (value: unknown) => readonly string[]
): BoardItem[] {
  // A block's children are ids. Their depth is independent of JSON nesting.
  // Stop at the same child as the picture reader, before allocating its subtree.
  const tree = (root: string) => {
    const values: unknown[] = [];
    const visit = (id: string, depth: number): string | null => {
      if (depth > LIMITS.NOTE_DEPTH_MAX)
        return m.drawing_board_note_depth({ max: LIMITS.NOTE_DEPTH_MAX });
      const block = blocks.get(id);
      if (!(block instanceof Y.Map)) return null;
      values.push(block);
      if (values.length - 1 > LIMITS.NOTE_BLOCKS_MAX)
        return m.drawing_board_note_blocks({ max: LIMITS.NOTE_BLOCKS_MAX });
      const children = block.get('sys:children');
      if (children instanceof Y.Array) {
        for (const child of children) {
          const issue = visit(String(child), depth + 1);
          if (issue) return issue;
        }
      }
      return null;
    };
    const bound = visit(root, 0);
    return { bound, values };
  };
  return [
    ...own.elements.map(({ id, yMap }) => ({
      bound: boundRefusal(yMap),
      formulas: [],
      id,
      latex: latexIn(yMap),
      values: [drawnOf(yMap)],
    })),
    ...own.blocks.map(({ id }) => {
      const { bound, values } = tree(id);
      return {
        bound: bound ?? boundRefusal(values[0], values),
        formulas: values.flatMap(formulas),
        id,
        // The block on the canvas, then the blocks under it, drawn whole.
        values: values.map((value, n) => (n === 0 ? drawnOf(value) : value)),
      };
    }),
  ];
}

/** What a board the server may draw holds and may not, naming its item. */
export type Finding = { id: string; message: string };

/** Every finding on a board the server may draw, lazily, in the order Done
 * says the first: each item's characters, then each item's numbers past the
 * editor's, then each item's inline formulas under the formula card's rule. An imported canvas also
 * checks card formulas here, since its formulas bypass the editor’s Save. */
export async function* findings(
  items: readonly BoardItem[],
  source?: 'workspace'
): AsyncGenerator<Finding> {
  for (const { id, latex = [], values } of items) {
    const char = refusedValue(values);
    if (char) yield { id, message: characterRefusal(char) };
    else
      for (const formula of latex) {
        const message =
          source === 'workspace'
            ? await inlineRefusal(formula)
            : await codedRefusal(formula);
        if (message) {
          yield { id, message };
          break;
        }
      }
  }
  for (const { bound, id } of items) if (bound) yield { id, message: bound };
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
