import * as Y from 'yjs';
import { BOARD_CATALOG } from '@/api/board.generated';
import { mergedCap } from '@/api/mergedCap';
import { YOUTUBE_ID } from '@/features/materials/youtubeUrl';
import { graphElementSchema } from '@/features/questions/validation';
import { PITCH_MAX } from '@/features/solid/figure';
import { isSolidForm, isSolidMark } from '@/features/solid/form';
import {
  AXIS_MAX,
  isColour,
  isPieArcs,
  isTextSize,
  LABEL_LENGTH_MAX,
} from './boardData';
import { isKlipyMedia, isListedEmoji, isWebAddress } from './boardPictureData';
import { isPolygonCorners } from './polygonShape';
import { isMarksFrame, isShapeMark } from './shapeMarks';
import { statisticsSchema } from './statisticsData';
import { isStrokePoints } from './strokePoints';

/* The board's rules (Epo 2026-11-22, "sure A then"): what each stored canvas
 * element and block may hold, key by key, read from its Y map as stored (never
 * `toJSON()`), so a string where a text belongs is told apart. The keys come from
 * the board catalog (server/internal/boardcatalog), which collab's board writer
 * reads too; each value name's rule is here (`NAMED`). Every board is
 * read through them as it opens and as peers write to it (boardLoad.ts); the
 * canvas room checks no content (Epo 2026-11-22). boardRules.corpus.test.ts runs
 * them over what BlockSuite's own code writes. Relations two people's honest
 * edits can break together (a mind map's nodes against the canvas, a group's
 * children, a connector's ends, the block tree's links) are not here (Epo
 * 2026-11-22, "but A seems simpler, do A"); a child's kind under its parent is
 * (`childFits`). */

/** A question's answer board or the workspace canvas: each holds what the board
 * catalog lists for it (Epo 2026-11-09). */
export type BoardKind = (typeof BOARD_CATALOG.boards)[number];

const held = new Map<BoardKind, ReturnType<typeof holdsOf>>();
function holdsOf(board: BoardKind) {
  const on = ({ boards }: { boards: readonly string[] }) =>
    boards.includes(board);
  return {
    elements: new Set<string>(
      BOARD_CATALOG.elements.filter(on).map(({ type }) => type)
    ),
    parents: new Map<string, readonly string[]>(
      BOARD_CATALOG.blocks
        .filter(on)
        .map(({ flavour, parents }) => [flavour, parents])
    ),
  };
}
/** What a board may hold: its blocks, each under the parents it may have (the page is
 * the root), and its canvas elements. The store checks none of this: it skips a
 * block it doesn't know and takes any tree. */
export function holds(board: BoardKind) {
  let found = held.get(board);
  if (!found) {
    found = holdsOf(board);
    held.set(board, found);
  }
  return found;
}

export type Fields = Record<string, unknown>;

/** BlockSuite's enums the rules read, from the board catalog
 * (boardRules.corpus.test.ts holds them equal to `@blocksuite/affine/model`'s), so
 * the preview reads a board without loading BlockSuite. */
export const ENUMS = BOARD_CATALOG.enums;

/** An element's or block's id, and a key of the lists keyed by id. */
const ID = /^[A-Za-z0-9_-]{1,128}$/;
export const isId = (value: unknown) =>
  typeof value === 'string' && ID.test(value) && value !== '__proto__';

/** A Yjs plain value (Any), as stored: no `__proto__` key anywhere (Yjs's Any
 * decoder turns one into the object's prototype; a text format's value is JSON,
 * which keeps it as an own key), and no bytes (a Uint8Array) or bigint at any
 * depth, which Yjs can carry but the board never writes inside one (a stroke's
 * points are a binary value of their own, `strokePoints` below). */
function isPlain(value: unknown): boolean {
  switch (typeof value) {
    case 'undefined':
    case 'string':
    case 'number':
    case 'boolean':
      return true;
    case 'object':
      if (value === null) return true;
      if (Array.isArray(value))
        return (
          Object.getPrototypeOf(value) === Array.prototype &&
          value.every(isPlain)
        );
      return (
        Object.getPrototypeOf(value) === Object.prototype &&
        !Object.hasOwn(value, '__proto__') &&
        Object.values(value).every(isPlain)
      );
    default:
      return false;
  }
}

/** A key's value as the rules read it: plain, bytes, a text, a map, an array,
 * or anything else (another Yjs type, an embed), which never fits. */
type Stored =
  | { kind: 'plain'; value: unknown }
  | { kind: 'bytes'; value: Uint8Array }
  | { kind: 'text'; value: Y.Text }
  | { kind: 'map'; value: Y.Map<unknown> }
  | { kind: 'array'; value: Y.Array<unknown> }
  | { kind: 'other' };
const OTHER: Stored = { kind: 'other' };

function stored({ content }: Y.Item): Stored {
  // A run of values (a client's overwritten ones, which Yjs merges into one
  // struct while its history keeps them): the key holds the last; each is plain.
  if (content instanceof Y.ContentAny)
    return content.arr.every(isPlain)
      ? { kind: 'plain', value: content.arr.at(-1) }
      : OTHER;
  if (content instanceof Y.ContentBinary)
    return { kind: 'bytes', value: content.content };
  if (!(content instanceof Y.ContentType)) return OTHER;
  const { type } = content;
  if (type instanceof Y.XmlText) return OTHER;
  if (type instanceof Y.Text) return { kind: 'text', value: type };
  if (type instanceof Y.Map) return { kind: 'map', value: type };
  if (type instanceof Y.Array) return { kind: 'array', value: type };
  return OTHER;
}

/** A map's live entries as stored. */
function* entries(map: Y.Map<unknown>): Generator<[string, Stored]> {
  for (const [key, item] of map._map)
    if (!item.deleted) yield [key, stored(item)];
}

/** A key's plain value; undefined for anything else. */
function plainAt(map: Y.Map<unknown>, key: string): unknown {
  const item = map._map.get(key);
  if (!item || item.deleted) return;
  const value = stored(item);
  return value.kind === 'plain' ? value.value : undefined;
}

/** A rule for a key's stored value; `id` is its entity's key. */
type Rule = (value: Stored, id: string) => boolean;
/** A key's rule, whether it must be there, and whether it may hold `undefined`. */
type Field = { fits: Rule; required: boolean; unset: boolean };
const opt = (fits: Rule): Field => ({ fits, required: false, unset: true });
const req = (fits: Rule): Field => ({ fits, required: true, unset: false });
/** An entity's keys (any other one doesn't fit), and how many are required. */
type Table = {
  fields: Record<string, Field>;
  required: number;
  /** What the kind checks across its keys (a card's). */
  whole?: (map: Y.Map<unknown>) => boolean;
};
const table = (
  fields: Record<string, Field>,
  whole?: (map: Y.Map<unknown>) => boolean
): Table => ({
  fields,
  required: Object.values(fields).filter(({ required }) => required).length,
  whole,
});

/** Whether a stored map holds only its table's keys, each fitting, and every
 * required one: present and not undefined. */
function tableFits(map: Y.Map<unknown>, { fields, required }: Table, id = '') {
  let found = 0;
  for (const [key, value] of entries(map)) {
    if (!Object.hasOwn(fields, key)) return false;
    const field = fields[key];
    if (value.kind === 'plain' && value.value === undefined) {
      if (!field.unset) return false;
      continue;
    }
    if (!field.fits(value, id)) return false;
    if (field.required) found += 1;
  }
  return found === required;
}

// Plain values.
const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const isString = (value: unknown): value is string => typeof value === 'string';
const isBoolean = (value: unknown) => typeof value === 'boolean';
const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const oneOf =
  (values: readonly unknown[]) =>
  (value: unknown): boolean =>
    values.includes(value);
const numbers = (length: number) => (value: unknown) =>
  Array.isArray(value) && value.length === length && value.every(finite);
const isPair = numbers(2);
const isBox = numbers(4);
const upTo =
  (max: number) =>
  (value: unknown): value is string =>
    isString(value) && value.length <= max;

/** `[x,y,w,h]`, as the board and its preview read a place. */
export function isPlace(xywh: unknown) {
  if (!isString(xywh)) return false;
  try {
    return isBox(JSON.parse(xywh));
  } catch {
    return false;
  }
}
/** A connector's end: on an element (by id) or at a point. */
const isConnection = (value: unknown) =>
  isObject(value) && (isString(value.id) || isPair(value.position));
const isShadow = (value: unknown) =>
  value === null ||
  (isObject(value) &&
    finite(value.blur) &&
    finite(value.offsetX) &&
    finite(value.offsetY) &&
    isColour(value.color));
const isLabelConstraints = (value: unknown) =>
  isObject(value) && isBoolean(value.hasMaxWidth) && finite(value.maxWidth);
const isLabelOffset = (value: unknown) =>
  isObject(value) &&
  finite(value.distance) &&
  (value.anchor === undefined || oneOf(ENUMS.labelAnchor)(value.anchor));
const isLabelStyle = (value: unknown) =>
  isObject(value) &&
  isColour(value.color) &&
  isString(value.fontFamily) &&
  finite(value.fontSize) &&
  oneOf(ENUMS.fontStyle)(value.fontStyle) &&
  oneOf(ENUMS.fontWeight)(value.fontWeight) &&
  oneOf(ENUMS.textAlign)(value.textAlign);
const isBooleans = (value: unknown) =>
  isObject(value) && Object.values(value).every(isBoolean);

// Stored values.
const plain =
  (fits: (value: unknown) => boolean): Rule =>
  (value) =>
    value.kind === 'plain' && fits(value.value);
const sameId: Rule = (value, id) =>
  value.kind === 'plain' && value.value === id;
/** A stroke's points: one binary value (`strokePoints.ts`). */
const strokePoints: Rule = (value) =>
  value.kind === 'bytes' && isStrokePoints(value.value);

/** Text content: string runs and formats whose values are plain (BlockSuite reads
 * each format through its schema and drops one that doesn't parse, so an object
 * such as a footnote's is fine), never an embed or a Yjs type. */
function textFits(text: Y.Text) {
  for (let item = text._start; item; item = item.right) {
    if (item.deleted) continue;
    const { content } = item;
    if (content instanceof Y.ContentString) continue;
    if (content instanceof Y.ContentFormat && isPlain(content.value)) continue;
    return false;
  }
  return true;
}
const text: Rule = (value) => value.kind === 'text' && textFits(value.value);

/** A map of id to entries, each as `fits` takes it. */
const mapOf =
  (fits: Rule): Rule =>
  (value) => {
    if (value.kind !== 'map') return false;
    for (const [key, entry] of entries(value.value))
      if (!(isId(key) && fits(entry, key))) return false;
    return true;
  };

/** A nested map holding only `fields`' keys (a note's). */
const nested = (fields: Record<string, Field>): Rule => {
  const rules = table(fields);
  return (value) => value.kind === 'map' && tableFits(value.value, rules);
};

/** A keyed list: a map of item id to the item and its order key (Epo 2026-11-16,
 * D10: a plane's elements; 2026-11-22: a chart's bars, labels and lines;
 * 2026-12-06: a shape's and a solid's marks), up to twice its `cap` in each
 * `group`, each item as `fits` takes it. */
const keyed = (
  cap: number,
  fits: (item: Fields) => boolean,
  group: (item: Fields) => unknown = () => null
): Rule => {
  const entry = (value: Stored, id: string) =>
    value.kind === 'plain' &&
    isObject(value.value) &&
    isString(value.value.order) &&
    isObject(value.value.element) &&
    value.value.element.id === id &&
    fits(value.value.element)
      ? value.value.element
      : null;
  return (value) => {
    if (value.kind !== 'map') return false;
    const counts = new Map<unknown, number>();
    for (const [key, item] of entries(value.value)) {
      const element = isId(key) && entry(item, key);
      if (!element) return false;
      const at = group(element);
      const count = (counts.get(at) ?? 0) + 1;
      if (count > mergedCap(cap)) return false;
      counts.set(at, count);
    }
    return true;
  };
};

/** One of a plane's elements, of any kind a graph holds, checked as every graph's
 * (the graph model's one element check, Epo 2026-11-16). */
const planeElementFits = (element: Fields) =>
  graphElementSchema.safeParse(element).success;
const barFits = (bar: Fields) =>
  finite(bar.value) &&
  upTo(LABEL_LENGTH_MAX)(bar.label) &&
  (bar.fill === undefined || isColour(bar.fill));
const pieLabelFits = (label: Fields) =>
  upTo(LABEL_LENGTH_MAX)(label.text) &&
  finite(label.angle) &&
  finite(label.reach) &&
  isTextSize(label.size);
/** A pie line, with the fill of the slice it starts. */
const spokeFits = (spoke: Fields) =>
  finite(spoke.angle) &&
  (spoke.arcs === undefined || isPieArcs(spoke.arcs)) &&
  (spoke.fill === undefined || isColour(spoke.fill));

const colour = plain(isColour);
const number = plain(finite);
const boolean = plain(isBoolean);
const string = plain(isString);
const enumOf = (values: readonly unknown[]) => plain(oneOf(values));

/** A picture: an emoji by its code points, or a GIF by its KLIPY link. */
function pictureFits(props: Fields) {
  const { kind, label, ref } = props;
  return (
    upTo(BOARD_CATALOG.limits.PICTURE_REF_MAX)(ref) &&
    upTo(BOARD_CATALOG.limits.PICTURE_LABEL_MAX)(label) &&
    ((kind === 'emoji' && isListedEmoji(ref)) ||
      (kind === 'klipy' && isKlipyMedia(ref)))
  );
}

/** A link card: a web address, and a YouTube video's id when it is one. */
function linkFits(props: Fields) {
  const { url, videoId } = props;
  return (
    upTo(BOARD_CATALOG.limits.LINK_URL_MAX)(url) &&
    isWebAddress(url) &&
    isString(videoId) &&
    (videoId === '' || YOUTUBE_ID.test(videoId))
  );
}

/** A material card: a workspace quiz, set or film by id, with its title. */
function materialFits(props: Fields) {
  const { kind, materialId, title } = props;
  return (
    (kind === 'quiz' || kind === 'flashcards' || kind === 'film') &&
    isString(materialId) &&
    materialId.length > 0 &&
    materialId.length <= BOARD_CATALOG.limits.MATERIAL_ID_MAX &&
    upTo(BOARD_CATALOG.limits.CARD_TITLE_MAX)(title)
  );
}

/** A block's children: ids, each a plain value. */
function childIds(array: Y.Array<unknown>) {
  for (let item = array._start; item; item = item.right) {
    if (item.deleted) continue;
    if (!(item.content instanceof Y.ContentAny)) return false;
    if (!item.content.arr.every(isId)) return false;
  }
  return true;
}

const NOTE_COLOURS = ['dark', 'light', 'normal'];
/** A note's background: a colour, or a map of its colours' strings that is one
 * by the same rule. */
const background: Rule = (value, id) => {
  if (colour(value, id)) return true;
  if (value.kind !== 'map') return false;
  const held: Record<string, string> = {};
  for (const [key, entry] of entries(value.value)) {
    if (!(NOTE_COLOURS.includes(key) && entry.kind === 'plain')) return false;
    if (!isString(entry.value)) return false;
    held[key] = entry.value;
  }
  return isColour(held);
};

/** A stored key as the board catalog lists it (server/internal/boardcatalog): its
 * name, whether it must be there and may hold `undefined`, and its value's name. */
type Kind = (typeof BOARD_CATALOG)['elements' | 'blocks'][number];
type CatalogKey = Kind['keys'][number];
type Value = CatalogKey['value'];
type Limit = keyof typeof BOARD_CATALOG.limits;
type CardValue = Extract<Value, `card:${string}`>;
type Named = Exclude<
  Value,
  CardValue | `enum:${string}` | `keyed:${string}` | `upTo:${string}`
>;
type ItemOf<V> = V extends `keyed:${string}:${infer Item}` ? Item : never;

/** Each value name's rule, by the names the catalog's keys use: a name added
 * there fails the type check until it has one here. */
const NAMED: Record<Named, Rule> = {
  axisMax: plain((value) => finite(value) && value > 0 && value <= AXIS_MAX),
  background,
  boolean,
  booleanMap: mapOf(boolean),
  booleans: plain(isBooleans),
  box: plain(isBox),
  children: (value) => value.kind === 'array' && childIds(value.value),
  colour,
  connection: plain(isConnection),
  depthAngle: plain((value) => finite(value) && Math.abs(value) <= 180),
  depthScale: plain((value) => finite(value) && value >= 0 && value <= 1),
  edgeless: nested({
    collapse: opt(boolean),
    collapsedHeight: opt(number),
    scale: opt(number),
    style: req(
      nested({
        borderRadius: opt(number),
        borderSize: opt(number),
        borderStyle: opt(enumOf(ENUMS.strokeStyle)),
        shadowType: opt(enumOf(ENUMS.noteShadow)),
      })
    ),
  }),
  groupChildren: mapOf(plain((value) => value === true)),
  id: sameId,
  labelConstraints: plain(isLabelConstraints),
  labelOffset: plain(isLabelOffset),
  labelStyle: plain(isLabelStyle),
  listOrder: plain((value) => value === null || finite(value)),
  // The box a dragged `polygon`'s marks are shared on (vendored local change 88).
  marksFrame: plain(isMarksFrame),
  maxWidth: plain((value) => value === false || finite(value)),
  mindmapChildren: mapOf(
    plain(
      (node) =>
        isObject(node) &&
        isString(node.index) &&
        (node.parent === undefined || isString(node.parent)) &&
        (node.collapsed === undefined || isBoolean(node.collapsed))
    )
  ),
  number,
  pair: plain(isPair),
  // A solid's tilt (Epo 2026-12-05, R1).
  pitch: plain((value) => finite(value) && Math.abs(value) <= PITCH_MAX),
  place: plain(isPlace),
  // A `polygon` shape's own corners (vendored local change 88).
  polygonCorners: plain(isPolygonCorners),
  positive: plain((value) => finite(value) && value > 0),
  shadow: plain(isShadow),
  // A solid's parts stacked face to face, each with its id and sizes (Epo
  // 2026-12-06, C1 and parts by id).
  solidForm: plain((value) => isSolidForm(value, isId)),
  statisticsData: plain((value) => statisticsSchema.safeParse(value).success),
  string,
  strokePoints,
  // The canvas's holder: BlockSuite's boxed map of element id to element.
  surfaceElements: (value) => {
    if (value.kind !== 'map') return false;
    const keys = [...entries(value.value)];
    return (
      keys.length === 2 &&
      keys.every(([key, entry]) =>
        key === 'type'
          ? entry.kind === 'plain' &&
            entry.value === '$blocksuite:internal:native$'
          : key === 'value' && entry.kind === 'map'
      )
    );
  },
  text,
};

/** Each keyed list's item rule. */
const ITEMS: Record<ItemOf<Value>, (item: Fields) => boolean> = {
  bar: barFits,
  graphElement: planeElementFits,
  pieLabel: pieLabelFits,
  // A circle's or flat polygon's marks (Epo 2026-12-06, N1).
  shapeMark: isShapeMark,
  // A solid's marks, naming parts and segments by id.
  solidMark: (mark) => isSolidMark(mark, isId),
  spoke: spokeFits,
};

/** What a keyed list's items are counted in: a shape's marks on each shape type
 * they were made on, every other list's as one. */
const GROUPS: Partial<Record<keyof typeof ITEMS, (item: Fields) => unknown>> = {
  shapeMark: ({ shape }) => shape,
};

/** Each capy card's check over its own props (no `prop:` prefix), which its
 * renderer reads together. Each of them is a string. */
const CARDS: Record<CardValue, (props: Fields) => boolean> = {
  'card:link': linkFits,
  'card:material': materialFits,
  'card:picture': pictureFits,
};
const isCardValue = (value: Value): value is CardValue =>
  Object.hasOwn(CARDS, value);

/** The value names this file has a rule for; an enum, limit or item the catalog
 * names and lacks fails the type check where its keys are read. */
type Known =
  | Named
  | CardValue
  | `enum:${keyof typeof ENUMS}`
  | `keyed:${Limit}:${keyof typeof ITEMS}`
  | `upTo:${Limit}`;
function ruleOf(value: Known): Rule {
  const [kind, name, item] = value.split(':');
  switch (kind) {
    case 'card':
      return string;
    case 'enum':
      return enumOf(ENUMS[name as keyof typeof ENUMS]);
    case 'keyed':
      return keyed(
        BOARD_CATALOG.limits[name as Limit],
        ITEMS[item as keyof typeof ITEMS],
        GROUPS[item as keyof typeof ITEMS]
      );
    case 'upTo':
      return plain(upTo(BOARD_CATALOG.limits[name as Limit]));
    default:
      return NAMED[value as Named];
  }
}

/** A kind's card value: its own props hold it, the same on each. */
const cardOf = (keys: readonly CatalogKey[]) =>
  keys.map(({ value }) => value).find(isCardValue);

/** A kind's table from its catalog keys; a card also checks its own props
 * together. */
function tableOf(keys: readonly CatalogKey[]): Table {
  const fields: Record<string, Field> = Object.fromEntries(
    keys.map(({ name, required, unset, value }) => [
      name,
      { fits: ruleOf(value), required, unset },
    ])
  );
  const card = cardOf(keys);
  if (!card) return table(fields);
  const fits = CARDS[card];
  const own = keys
    .filter(({ value }) => value === card)
    .map(({ name }) => name);
  return table(fields, (map) =>
    fits(
      Object.fromEntries(
        own.map((name) => [name.slice('prop:'.length), plainAt(map, name)])
      )
    )
  );
}

/** What an element type checks across its keys: a `polygon` shape draws from
 * its corners, so it has them (vendored local change 88). */
const WHOLE: Partial<Record<string, (map: Y.Map<unknown>) => boolean>> = {
  shape: (shape) =>
    plainAt(shape, 'shapeType') !== 'polygon' ||
    isPolygonCorners(plainAt(shape, 'corners')),
};

/** Each canvas element type's stored keys. */
const ELEMENTS: Record<string, Table> = Object.fromEntries(
  BOARD_CATALOG.elements.map(({ keys, type }) => [
    type,
    table(tableOf(keys).fields, WHOLE[type]),
  ])
);

/** A stored canvas element under its key `id`, as the board's rules take it: a
 * type the board holds, and only that type's keys, each within its limits. */
export function elementFits(
  id: string,
  element: Y.Map<unknown>,
  board: BoardKind
) {
  const type = plainAt(element, 'type');
  return (
    isString(type) &&
    holds(board).elements.has(type) &&
    Object.hasOwn(ELEMENTS, type) &&
    isId(id) &&
    tableFits(element, ELEMENTS[type], id) &&
    (ELEMENTS[type].whole?.(element) ?? true)
  );
}

/** Each capy card flavour's check. */
const CARD_FLAVOURS = new Map<string, (props: Fields) => boolean>(
  BOARD_CATALOG.blocks.flatMap(({ flavour, keys }) => {
    const card = cardOf(keys);
    return card ? [[flavour, CARDS[card]] as const] : [];
  })
);

/** A capy card's own props (no `prop:` prefix) as its renderer expects them, with a
 * place and a turn: the paste of the workspace canvas's copied cards asks this of
 * a clipboard's plain props. */
export function embedFits(flavour: string, props: Fields) {
  const fits = CARD_FLAVOURS.get(flavour);
  if (!fits) return false;
  return fits(props) && finite(props.rotate) && isPlace(props.xywh);
}

/** Each flavour's stored keys (its props as `prop:` + the name). */
const BLOCKS: Record<string, Table> = Object.fromEntries(
  BOARD_CATALOG.blocks.map(({ flavour, keys }) => [flavour, tableOf(keys)])
);

/** The props the board catalog gives only some boards' blocks (its `props`), each
 * value's rule. */
const BOARD_PROPS: Record<(typeof BOARD_CATALOG.props)[number]['name'], Field> =
  {
    // A question's answer area's top left, [x, y] (boardArea.ts).
    area: opt(plain(isPair)),
    model3d: opt(
      plain((value) => typeof value === 'string' && value.length <= 256 * 1024)
    ),
  };

const tables = new Map<BoardKind, Record<string, Table>>();
/** Each flavour's keys on `board`: its own, and the props the catalog gives it
 * there. */
function blockTables(board: BoardKind) {
  let found = tables.get(board);
  if (found) return found;
  found = { ...BLOCKS };
  for (const { boards, flavour, name } of BOARD_CATALOG.props) {
    if (!(boards as readonly string[]).includes(board)) continue;
    const { fields, whole } = found[flavour];
    found[flavour] = table(
      { ...fields, [`prop:${name}`]: BOARD_PROPS[name] },
      whole
    );
  }
  tables.set(board, found);
  return found;
}

/** Whether a flavour's blocks take BlockSuite's lock (`lockedBySelf`): the ones
 * that stand on the canvas. */
export const takesLock = (flavour: string) =>
  Object.hasOwn(BLOCKS, flavour) &&
  Object.hasOwn(BLOCKS[flavour].fields, 'prop:lockedBySelf');

/** A stored block under its key `id`, as the board's rules take it, one block at
 * a time (where it sits is `childFits`'): a flavour the board holds, and only that
 * flavour's keys on this board, each within its limits. */
export function blockFits(id: string, block: Y.Map<unknown>, board: BoardKind) {
  const flavour = plainAt(block, 'sys:flavour');
  const rules = blockTables(board);
  if (
    !(
      isString(flavour) &&
      holds(board).parents.has(flavour) &&
      Object.hasOwn(rules, flavour) &&
      isId(id)
    )
  )
    return false;
  const own = rules[flavour];
  return tableFits(block, own, id) && (own.whole?.(block) ?? true);
}

/** Whether `child` may sit under `parent`: its flavour lists the parent's. */
export function childFits(
  parent: Y.Map<unknown>,
  child: Y.Map<unknown>,
  board: BoardKind
) {
  const above = plainAt(parent, 'sys:flavour');
  const flavour = plainAt(child, 'sys:flavour');
  return (
    isString(above) &&
    isString(flavour) &&
    (holds(board).parents.get(flavour)?.includes(above) ?? false)
  );
}
