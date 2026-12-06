import { BOARD_CATALOG } from '@/api/board.generated';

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
export const SIZE_KEYS = {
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
export const TOP_SIZE_KEYS = {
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
export function topFaceOf({ kind }: SolidPart): TopFace | null {
  if (kind === 'cube' || kind === 'cuboid') return 'square';
  return kind === 'cylinder' || kind === 'frustum' ? 'round' : null;
}

/** What stacks on each top face (C1), + Solid's pick first. */
export const TOPS = {
  round: ['cone', 'hemisphere'],
  square: ['pyramid', 'cuboid'],
} as const satisfies Record<TopFace, readonly TopKind[]>;

const fitsOn = (below: SolidPart, kind: unknown) => {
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
  let below: SolidPart = base;
  for (const top of tops) {
    if (!fitsOn(below, top.kind) || kept.length + 1 >= SOLID_PARTS_MAX) break;
    kept.push(top);
    below = top;
  }
  return [base, ...kept];
}

/** What can stack on the form's top part; none when it is full. */
export const topsFor = (form: SolidForm): readonly TopKind[] => {
  const top = form.at(-1);
  const face = top ? topFaceOf(top) : null;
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
 * 2026-12-05) and a part stacked on top keeps the marks below. A name's id is
 * its corner's (`nameId`), so two renames of one corner are one value. */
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
export function partsOf(mark: SolidMark): number[] {
  switch (mark.type) {
    case 'name':
    case 'point':
      return [mark.at.part];
    case 'segment':
      return [mark.from.part, mark.to.part];
    case 'angle':
      return mark.at.map(({ part }) => part);
    case 'lineFace':
      return [...mark.line.map(({ part }) => part), mark.face.part];
    case 'faceAngle':
      return mark.faces.map(({ part }) => part);
    case 'length':
      return 'part' in mark.at ? [mark.at.part] : [];
  }
}

/** `on` for a mark using `parts` of a solid of `kinds`. */
export const onFor = (kinds: readonly SolidKind[], parts: readonly number[]) =>
  kinds.slice(0, Math.max(0, ...parts) + 1);

/** The most corners and flat faces a part has (a cuboid's). */
export const CORNERS_MAX = 8;
export const FACES_MAX = 6;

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

/** A stored form: a bottom part with exactly its sizes, then up to the cap of
 * parts each stacked on a top that takes it, with exactly its own height. */
export function isSolidForm(value: unknown): value is SolidForm {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > SOLID_PARTS_MAX
  )
    return false;
  const [base, ...tops] = value as unknown[];
  if (!(isObject(base) && isSolidKind(base.kind))) return false;
  if (!holds(base, SIZE_KEYS[base.kind])) return false;
  let below = base as SolidPart;
  for (const top of tops) {
    if (!(isObject(top) && fitsOn(below, top.kind))) return false;
    if (!holds(top, TOP_SIZE_KEYS[top.kind as TopKind])) return false;
    below = top as SolidTop;
  }
  return true;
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

/** The mark checks, given how many parts its `on` holds. */
function refChecks(parts: number) {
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
      return (
        keysAre(value, ['segment']) &&
        typeof value.segment === 'string' &&
        value.segment.length > 0
      );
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

/** A stored mark, by its type's keys and its refs' ranges: which corners and
 * faces its parts have is the drawing's to read. */
export function isSolidMark(mark: Record<string, unknown>) {
  const { on } = mark;
  if (
    !(
      Array.isArray(on) &&
      on.length >= 1 &&
      on.length <= SOLID_PARTS_MAX &&
      on.every(isSolidKind)
    )
  )
    return false;
  const { isCorner, isFace, isLengthAt, isPoint, isTriple } = refChecks(
    on.length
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
