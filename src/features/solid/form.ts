import { BOARD_CATALOG } from '@/api/board.generated';
import { mergedCap } from '@/api/mergedCap';

/* A solid card's stored value (Epo 2026-12-05, B1/R1/P1; 2026-12-06 round 3,
 * S1/C1/H1): its parts stacked face to face, and the marks made on it, each
 * point stored where it sits on a part (a corner, a share along an edge, a place
 * on a flat face or a rim), so a size change keeps it in its place. No geometry
 * here: `mesh.ts` builds the solid, `figure.ts` draws it. */

export const SOLID_KINDS = [
  'cube',
  'cuboid',
  'prism',
  'pyramid',
  'cylinder',
  'cone',
  'sphere',
  'hemisphere',
  'frustum',
] as const;
export type SolidKind = (typeof SOLID_KINDS)[number];

/** A solid on its own, or the bottom part of a stack: its kind and sizes. A
 * frustum's `r` is its bottom radius, `t` its top. */
export type SolidBase =
  | { a: number; kind: 'cube' }
  | { d: number; h: number; kind: 'cuboid'; w: number }
  | { h: number; kind: 'prism'; l: number; w: number }
  | { h: number; kind: 'pyramid'; w: number }
  | { h: number; kind: 'cylinder' | 'cone'; r: number }
  | { h: number; kind: 'frustum'; r: number; t: number }
  | { kind: 'sphere' | 'hemisphere'; r: number };

/** A part stacked on the one below (C1): it takes that one's top face (a cone or
 * hemisphere the rim's radius, a cuboid or pyramid the face's size) and keeps
 * its own height; a hemisphere's height is its radius. */
export type SolidTop =
  | { h: number; kind: 'cone' | 'cuboid' | 'pyramid' }
  | { kind: 'hemisphere' };
export type TopKind = SolidTop['kind'];
export type SolidPart = SolidBase | SolidTop;

/** The bottom part, then each one stacked on the one below, stored as one value
 * so a kind and sizes never come from two people's edits apart. */
export type SolidForm = readonly [SolidBase, ...SolidTop[]];

export type SizeKey = 'a' | 'd' | 'h' | 'l' | 'r' | 't' | 'w';

/** Each kind's sizes on its own, in the editor's order. */
const SIZE_KEYS = {
  cone: ['r', 'h'],
  cube: ['a'],
  cuboid: ['w', 'd', 'h'],
  cylinder: ['r', 'h'],
  frustum: ['r', 't', 'h'],
  hemisphere: ['r'],
  prism: ['w', 'h', 'l'],
  pyramid: ['w', 'h'],
  sphere: ['r'],
} as const satisfies Record<SolidKind, readonly SizeKey[]>;

/** A stacked part's own sizes. */
const TOP_SIZE_KEYS = {
  cone: ['h'],
  cuboid: ['h'],
  hemisphere: [],
  pyramid: ['h'],
} as const satisfies Record<TopKind, readonly SizeKey[]>;

/** The sizes the part at `index` holds itself. */
export const partSizes = (
  form: SolidForm,
  index: number
): readonly SizeKey[] =>
  index
    ? TOP_SIZE_KEYS[(form[index] as SolidTop).kind]
    : SIZE_KEYS[form[0].kind];

/** One of a part's sizes. */
export const sizeOf = (part: SolidPart, key: SizeKey) =>
  (part as Partial<Record<SizeKey, number>>)[key];

/** The face a part's top leaves for another: a cube's or cuboid's corners, a
 * cylinder's or frustum's circle; none on a point, a ridge or a dome. */
export type TopFace = 'round' | 'square';
export function topFaceOf(kind: SolidKind): TopFace | null {
  if (kind === 'cube' || kind === 'cuboid') return 'square';
  return kind === 'cylinder' || kind === 'frustum' ? 'round' : null;
}

/** What stacks on each top face (C1), + Solid's pick first. */
export const TOPS = {
  round: ['cone', 'hemisphere'],
  square: ['pyramid', 'cuboid'],
} as const satisfies Record<TopFace, readonly TopKind[]>;

const fitsOn = (below: SolidKind, kind: unknown) => {
  const face = topFaceOf(below);
  return !!face && (TOPS[face] as readonly unknown[]).includes(kind);
};

/** What a new solid of each kind holds. */
export const NEW_PARTS: Record<SolidKind, SolidBase> = {
  cone: { h: 6, kind: 'cone', r: 3 },
  cube: { a: 4, kind: 'cube' },
  cuboid: { d: 4, h: 3, kind: 'cuboid', w: 6 },
  cylinder: { h: 6, kind: 'cylinder', r: 2.5 },
  frustum: { h: 5, kind: 'frustum', r: 4, t: 2.5 },
  hemisphere: { kind: 'hemisphere', r: 3 },
  prism: { h: 4, kind: 'prism', l: 7, w: 5 },
  pyramid: { h: 6, kind: 'pyramid', w: 5 },
  sphere: { kind: 'sphere', r: 3 },
};

/** What a new stacked part holds (the mock's cone is 4 high). */
export const NEW_TOPS: Record<TopKind, SolidTop> = {
  cone: { h: 4, kind: 'cone' },
  cuboid: { h: 3, kind: 'cuboid' },
  hemisphere: { kind: 'hemisphere' },
  pyramid: { h: 4, kind: 'pyramid' },
};

export const newForm = (kind: SolidKind): SolidForm => [NEW_PARTS[kind]];

export const {
  SOLID_MARKS_MAX,
  SOLID_PARTS_MAX,
  SOLID_SIZE_MAX,
  SOLID_SIZE_MIN,
  SOLID_TEXT_MAX,
} = BOARD_CATALOG.limits;
/** A size field's step in the editor. */
export const SIZE_STEP = 0.5;

/** The parts that still stand after one changed: each up to the first whose
 * face below no longer takes it, and no more than the cap. */
export function restack(base: SolidBase, tops: readonly SolidTop[]): SolidForm {
  const kept: SolidTop[] = [];
  let below: SolidKind = base.kind;
  for (const top of tops) {
    if (!fitsOn(below, top.kind) || kept.length + 1 >= SOLID_PARTS_MAX) break;
    kept.push(top);
    below = top.kind;
  }
  return [base, ...kept];
}

/** What can stack on the form's top part; none when it is full. */
export const topsFor = (form: SolidForm): readonly TopKind[] => {
  const top = form.at(-1);
  const face = top ? topFaceOf(top.kind) : null;
  return face && form.length < SOLID_PARTS_MAX ? TOPS[face] : [];
};

/** The parts' kinds, bottom up. */
export const kindsOf = (form: SolidForm): SolidKind[] =>
  form.map(({ kind }) => kind);

// ---------------------------------------------------------------- marks

/** A part's corner by its index (a pyramid's or cone's apex, a sphere's centre
 * too); a part's flat face by its index (a disc counts: a cylinder's bottom 0,
 * top 1). */
export type CornerRef = { corner: number; part: number };
export type FaceRef = { face: number; part: number };

/** A point where it sits on a part: a corner, a share `t` along an edge from its
 * first corner, or a place on a flat face. On a polygon the place is shares
 * along its first and last sides from its first corner; on a disc it is shares
 * of the radius along x and z, so its rim is a place at radius 1 (an angle
 * round it) and its centre (0, 0). */
export type PointRef =
  | CornerRef
  | { edge: [number, number]; part: number; t: number }
  | (FaceRef & { u: number; v: number });

/** Where a length label sits: on an edge, on a segment mark (by its id), or
 * beside a round side's outline, on the screen's left or right. */
export type LengthAt =
  | { edge: [number, number]; part: number }
  | { segment: string }
  | { part: number; side: 'left' | 'right' };

/** What the editor adds: a corner's own name, a placed point and its name, a
 * segment joining two points, an angle at the middle of three points, the angle
 * between a line and a face, the angle between two faces along their shared
 * edge, and a length label. Each holds `on`, the kinds of the parts from the
 * bottom up to the highest one it uses, and is drawn only while the solid's
 * parts start with those, so a kind change keeps it for a change back (Epo
 * 2026-12-05) and a part stacked on top keeps the marks below; the marks on
 * the parts above one changed or taken off move with them (`marksAfter`). A
 * name's id is its corner's (`nameId`), so two renames of one corner are one
 * value. */
export type SolidMark = { id: string; on: SolidKind[] } & (
  | { at: CornerRef; text: string; type: 'name' }
  | { at: PointRef; text: string; type: 'point' }
  | { from: PointRef; to: PointRef; type: 'segment' }
  | { at: [PointRef, PointRef, PointRef]; text: string; type: 'angle' }
  | {
      face: FaceRef;
      line: [PointRef, PointRef];
      text: string;
      type: 'lineFace';
    }
  | { faces: [FaceRef, FaceRef]; text: string; type: 'faceAngle' }
  | { at: LengthAt; text: string; type: 'length' }
);
export type MarkType = SolidMark['type'];

export const nameId = (on: readonly SolidKind[], { corner, part }: CornerRef) =>
  `name-${on.join('_')}-${part}-${corner}`;

/** Whether a mark made on `on` is drawn on a solid of `kinds`. */
export const marksOn = (
  on: readonly SolidKind[],
  kinds: readonly SolidKind[]
) => on.length <= kinds.length && on.every((kind, i) => kind === kinds[i]);

/** The parts a mark's refs use. */
export const partsOf = (mark: SolidMark) =>
  refsOf(mark).map(({ part }) => part);

/** A ref to a place on one part. */
type PartRef = PointRef | FaceRef | Extract<LengthAt, { part: number }>;

/** The refs a mark stands on. */
function refsOf(mark: SolidMark): PartRef[] {
  switch (mark.type) {
    case 'name':
    case 'point':
      return [mark.at];
    case 'segment':
      return [mark.from, mark.to];
    case 'angle':
      return mark.at;
    case 'lineFace':
      return [...mark.line, mark.face];
    case 'faceAngle':
      return mark.faces;
    case 'length':
      return 'part' in mark.at ? [mark.at] : [];
  }
}

/** Whether a ref lies on the top face a part of `kind` leaves for the one
 * above, as `mesh.ts` numbers it: a box's corners 4 to 7, the edges between
 * them and its face 1; a cylinder's or frustum's top disc, its face 1. */
function onTop(kind: SolidKind, ref: PartRef) {
  const face = topFaceOf(kind);
  if ('face' in ref) return !!face && ref.face === 1;
  if (face !== 'square') return false;
  if ('corner' in ref) return ref.corner >= 4;
  return 'edge' in ref && ref.edge.every((corner) => corner >= 4);
}

/** `on` for a mark using `parts` of a solid of `kinds`. */
export const onFor = (kinds: readonly SolidKind[], parts: readonly number[]) =>
  kinds.slice(0, Math.max(0, ...parts) + 1);

/** A mark with each part it uses renumbered by `to`. */
function renumbered(mark: SolidMark, to: (part: number) => number): SolidMark {
  const ref = <R extends { part: number }>(one: R): R => ({
    ...one,
    part: to(one.part),
  });
  switch (mark.type) {
    case 'name':
      return { ...mark, at: ref(mark.at) };
    case 'point':
      return { ...mark, at: ref(mark.at) };
    case 'segment':
      return { ...mark, from: ref(mark.from), to: ref(mark.to) };
    case 'angle':
      return {
        ...mark,
        at: [ref(mark.at[0]), ref(mark.at[1]), ref(mark.at[2])],
      };
    case 'lineFace':
      return {
        ...mark,
        face: ref(mark.face),
        line: [ref(mark.line[0]), ref(mark.line[1])],
      };
    case 'faceAngle':
      return { ...mark, faces: [ref(mark.faces[0]), ref(mark.faces[1])] };
    case 'length':
      return 'part' in mark.at ? { ...mark, at: ref(mark.at) } : mark;
  }
}

/** The marks once the part at `index` of a solid of `kinds` turns to `kind` or
 * (null) comes off, each following its own part: a mark on that part comes off
 * with it, or stays kept for its kind; one on the parts above it alone moves
 * with them; the rest stay as they are. A length label on a segment goes as
 * its segment does. A mark that would land on a stack that can't stand stays
 * as it is, and so do the names should one land on a corner a name holds.
 * Null when a run of marks would pass what the board takes. */
export function marksAfter(
  marks: readonly SolidMark[],
  kinds: readonly SolidKind[],
  index: number,
  kind: SolidKind | null
): SolidMark[] | null {
  const byId = new Map(marks.map((mark) => [mark.id, mark]));
  /** Whether a mark (a label its segment) stands on the part itself. A shared
   * place is stored on the lower part, so in a mark reaching above it one on
   * its top face stands on the part above, whose bottom that face is. */
  const usesIt = (mark: SolidMark) => {
    const segment =
      mark.type === 'length' && 'segment' in mark.at
        ? byId.get(mark.at.segment)
        : null;
    const { on } = segment ?? mark;
    return refsOf(segment ?? mark).some(
      (ref) =>
        ref.part === index &&
        !(on.length > index + 1 && onTop(kinds[index], ref))
    );
  };
  const after = (mark: SolidMark): SolidMark | null => {
    const { on } = mark;
    // Made on the parts below it alone, or on another stack below it.
    if (
      on.length <= index ||
      on.some((one, i) => i < index && one !== kinds[i])
    )
      return mark;
    const onIt = usesIt(mark);
    if (kind === null && onIt) return null;
    if (onIt || on[index] !== kinds[index]) return mark;
    // Off: a place on its top face goes to the same place on the top of the
    // part below (a stacked cuboid's top is numbered as that one). Changed: a
    // kind with the same top numbers it alike (cube and cuboid, cylinder and
    // frustum), so a place there stays; on any other the parts above come off.
    const moved =
      kind === null
        ? renumbered(
            { ...mark, on: on.filter((_, i) => i !== index) },
            (part) => (part >= index ? part - 1 : part)
          )
        : { ...mark, on: on.map((one, i) => (i === index ? kind : one)) };
    if (!isStack(moved.on)) return mark;
    return moved.type === 'name'
      ? { ...moved, id: nameId(moved.on, moved.at) }
      : moved;
  };
  const moves = marks.flatMap((mark) => {
    const now = after(mark);
    return now ? [{ now, was: mark }] : [];
  });
  const held = new Set(
    moves.flatMap(({ now, was }) => (now === was ? [now.id] : []))
  );
  const namesStay = moves.some(
    ({ now, was }) => now !== was && now.type === 'name' && held.has(now.id)
  );
  const next = moves.map(({ now, was }) =>
    namesStay && was.type === 'name' ? was : now
  );
  const runs = new Map<string, number>();
  for (const { on } of next)
    runs.set(String(on), (runs.get(String(on)) ?? 0) + 1);
  return [...runs.values()].every(
    (count) => count <= mergedCap(SOLID_MARKS_MAX)
  )
    ? next
    : null;
}

/** The most corners and flat faces a part has (a cuboid's). */
const CORNERS_MAX = 8;
const FACES_MAX = 6;

/** The name a placed point gets: a centre O, O′, O″; a midpoint M; an apex V;
 * any other point the first free letter. */
export function freeName(
  taken: ReadonlySet<string>,
  of: 'apex' | 'centre' | 'midpoint' | 'point'
) {
  const first = {
    apex: ['V'],
    centre: ['O', 'O′', 'O″', 'O‴'],
    midpoint: ['M'],
    point: [],
  }[of];
  const free = first.find((name) => !taken.has(name));
  if (free) return free;
  for (let round = 0; ; round++)
    for (let letter = 0; letter < 26; letter++) {
      const name = `${String.fromCharCode(65 + letter)}${'′'.repeat(round)}`;
      if (!taken.has(name)) return name;
    }
}

// ---------------------------------------------------------------- checks

const isSize = (value: unknown) =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= SOLID_SIZE_MIN &&
  value <= SOLID_SIZE_MAX;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Exactly these keys. */
const keysAre = (value: Record<string, unknown>, keys: readonly string[]) => {
  const held = Object.keys(value);
  return (
    held.length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
};

export const isSolidKind = (value: unknown): value is SolidKind =>
  (SOLID_KINDS as readonly unknown[]).includes(value);

const holds = (value: Record<string, unknown>, sizes: readonly string[]) =>
  keysAre(value, ['kind', ...sizes]) &&
  sizes.every((key) => isSize(value[key]));

/** Kinds bottom up: a solid's, then up to the cap of parts, each one a top
 * below it takes. */
const isStack = (kinds: unknown): kinds is SolidKind[] =>
  Array.isArray(kinds) &&
  kinds.length >= 1 &&
  kinds.length <= SOLID_PARTS_MAX &&
  isSolidKind(kinds[0]) &&
  kinds.every((kind, i) => !i || fitsOn(kinds[i - 1], kind));

/** A stored form: a stack of parts, the bottom one with exactly its sizes,
 * each above it with exactly its own height. */
export function isSolidForm(value: unknown): value is SolidForm {
  if (!(Array.isArray(value) && value.every(isObject))) return false;
  const kinds = value.map(({ kind }) => kind);
  if (!isStack(kinds)) return false;
  const [base, ...tops] = value;
  return (
    holds(base, SIZE_KEYS[kinds[0]]) &&
    tops.every((top, i) => holds(top, TOP_SIZE_KEYS[kinds[i + 1] as TopKind]))
  );
}

const isIndex = (value: unknown, below: number): value is number =>
  Number.isInteger(value) &&
  (value as number) >= 0 &&
  (value as number) < below;
const isShare = (value: unknown, least: number) =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= least &&
  value <= 1;
const isCornerPair = (value: unknown) =>
  Array.isArray(value) &&
  value.length === 2 &&
  value.every((corner) => isIndex(corner, CORNERS_MAX)) &&
  value[0] !== value[1];
const isText = (value: unknown) =>
  typeof value === 'string' && value.length <= SOLID_TEXT_MAX;

/** The mark checks, given how many parts its `on` holds and the board's id
 * format. */
function refChecks(parts: number, isId: (value: unknown) => boolean) {
  const isPart = (value: unknown) => isIndex(value, parts);
  const isCorner = (value: unknown): value is CornerRef =>
    isObject(value) &&
    keysAre(value, ['corner', 'part']) &&
    isPart(value.part) &&
    isIndex(value.corner, CORNERS_MAX);
  const isFace = (value: unknown) =>
    isObject(value) &&
    keysAre(value, ['face', 'part']) &&
    isPart(value.part) &&
    isIndex(value.face, FACES_MAX);
  const isPoint = (value: unknown) => {
    if (!isObject(value)) return false;
    if ('corner' in value) return isCorner(value);
    if ('edge' in value)
      return (
        keysAre(value, ['edge', 'part', 't']) &&
        isPart(value.part) &&
        isCornerPair(value.edge) &&
        isShare(value.t, 0)
      );
    return (
      keysAre(value, ['face', 'part', 'u', 'v']) &&
      isPart(value.part) &&
      isIndex(value.face, FACES_MAX) &&
      isShare(value.u, -1) &&
      isShare(value.v, -1)
    );
  };
  const isLengthAt = (value: unknown) => {
    if (!isObject(value)) return false;
    if ('segment' in value)
      return keysAre(value, ['segment']) && isId(value.segment);
    if ('side' in value)
      return (
        keysAre(value, ['part', 'side']) &&
        isPart(value.part) &&
        (value.side === 'left' || value.side === 'right')
      );
    return (
      keysAre(value, ['edge', 'part']) &&
      isPart(value.part) &&
      isCornerPair(value.edge)
    );
  };
  const isTriple = (
    value: unknown,
    fits: (one: unknown) => boolean,
    n: number
  ) => Array.isArray(value) && value.length === n && value.every(fits);
  return { isCorner, isFace, isLengthAt, isPoint, isTriple };
}

/** A stored mark, by its type's keys, its refs' ranges and `on` a stack that
 * can stand; a length label names its segment in `isId`, the board's id
 * format. Which corners and faces its parts have is the drawing's to read. */
export function isSolidMark(
  mark: Record<string, unknown>,
  isId: (value: unknown) => boolean
) {
  const { on } = mark;
  if (!isStack(on)) return false;
  const { isCorner, isFace, isLengthAt, isPoint, isTriple } = refChecks(
    on.length,
    isId
  );
  const keys = (...rest: string[]) => keysAre(mark, ['id', 'on', ...rest]);
  switch (mark.type) {
    case 'name':
      return (
        keys('at', 'text', 'type') &&
        isCorner(mark.at) &&
        mark.at.part === on.length - 1 &&
        mark.id === nameId(on, mark.at) &&
        isText(mark.text)
      );
    case 'point':
      return (
        keys('at', 'text', 'type') && isPoint(mark.at) && isText(mark.text)
      );
    case 'segment':
      return (
        keys('from', 'to', 'type') && isPoint(mark.from) && isPoint(mark.to)
      );
    case 'angle':
      return (
        keys('at', 'text', 'type') &&
        isTriple(mark.at, isPoint, 3) &&
        isText(mark.text)
      );
    case 'lineFace':
      return (
        keys('face', 'line', 'text', 'type') &&
        isTriple(mark.line, isPoint, 2) &&
        isFace(mark.face) &&
        isText(mark.text)
      );
    case 'faceAngle':
      return (
        keys('faces', 'text', 'type') &&
        isTriple(mark.faces, isFace, 2) &&
        isText(mark.text)
      );
    case 'length':
      return (
        keys('at', 'text', 'type') && isLengthAt(mark.at) && isText(mark.text)
      );
    default:
      return false;
  }
}
