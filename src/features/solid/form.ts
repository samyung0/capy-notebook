import { BOARD_CATALOG } from '@/api/board.generated';
import { ANGLE_SCALES, type AngleStyle } from '@/features/graph/angleStyle';
import { LABEL_OFFSET_MAX } from '@/features/graph/model';
import { netOrigins } from './mesh';
import { type Surface, validDiscarded, validSurface } from './surface';

/* A solid card's stored value (Epo 2026-12-05, B1/R1/P1; 2026-12-06 round 3,
 * S1/C1/H1, and parts by id): its parts stacked face to face, each with an id
 * it keeps through size and kind changes, and the marks made on it, each point
 * stored where it sits on a part (a corner, a share along an edge, a place on a
 * flat face or a rim), so a size change keeps it in its place. No geometry
 * here: `mesh.ts` builds the solid, `figure.ts` draws it. */

export const SOLID_KINDS = [
  'cube',
  'cuboid',
  'prism',
  'pyramid',
  'triangularPyramid',
  'rectangularPyramid',
  'cylinder',
  'cone',
  'sphere',
  'hemisphere',
  'frustum',
  'surface',
] as const;
export type SolidKind = (typeof SOLID_KINDS)[number];

export const isRoundKind = (kind: SolidKind) =>
  kind === 'cylinder' ||
  kind === 'cone' ||
  kind === 'frustum' ||
  kind === 'sphere' ||
  kind === 'hemisphere';

/** A solid on its own, or the bottom part of a stack: its kind and sizes. A
 * frustum's `r` is its bottom radius, `t` its top. */
type BaseSizes =
  | Surface
  | { a: number; kind: 'cube' }
  | {
      d: number;
      h: number;
      kind: 'cuboid' | 'rectangularPyramid' | 'triangularPyramid';
      w: number;
    }
  | { h: number; kind: 'prism'; l: number; w: number }
  | { h: number; kind: 'pyramid'; w: number }
  | { h: number; kind: 'cylinder' | 'cone'; r: number }
  | { h: number; kind: 'frustum'; r: number; t: number }
  | { kind: 'sphere' | 'hemisphere'; r: number };

/** A part stacked on the one below (C1): it takes that one's top face (a cone or
 * hemisphere the rim's radius, a cuboid or pyramid the face's size) and keeps
 * its own height; a hemisphere's height is its radius. */
type TopSizes =
  | { h: number; kind: 'cone' | 'cuboid' | 'pyramid' }
  | { kind: 'hemisphere' };

/** Each part holds its id, in the board's id format, which marks name it by. */
export type SolidBase = BaseSizes & { id: string };
export type SolidTop = TopSizes & { id: string };
export type TopKind = TopSizes['kind'];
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
  rectangularPyramid: ['w', 'd', 'h'],
  sphere: ['r'],
  surface: [],
  triangularPyramid: ['w', 'd', 'h'],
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

/** What stacks on each top face (C1), the first is used by Stack on top. */
export const TOPS = {
  round: ['cone', 'hemisphere'],
  square: ['pyramid', 'cuboid'],
} as const satisfies Record<TopFace, readonly TopKind[]>;

const fitsOn = (below: SolidKind, kind: unknown) => {
  const face = topFaceOf(below);
  return !!face && (TOPS[face] as readonly unknown[]).includes(kind);
};

/** What a new solid of each kind holds, but its id. */
export const NEW_PARTS: Record<SolidKind, BaseSizes> = {
  cone: { h: 6, kind: 'cone', r: 3 },
  cube: { a: 4, kind: 'cube' },
  cuboid: { d: 4, h: 3, kind: 'cuboid', w: 6 },
  cylinder: { h: 6, kind: 'cylinder', r: 2.5 },
  frustum: { h: 5, kind: 'frustum', r: 4, t: 2.5 },
  hemisphere: { kind: 'hemisphere', r: 3 },
  prism: { h: 4, kind: 'prism', l: 7, w: 5 },
  pyramid: { h: 6, kind: 'pyramid', w: 5 },
  rectangularPyramid: { d: 4, h: 6, kind: 'rectangularPyramid', w: 6 },
  sphere: { kind: 'sphere', r: 3 },
  surface: {
    faces: [
      [0, 1, 2],
      [0, 1, 3],
      [1, 2, 3],
      [2, 0, 3],
    ],
    kind: 'surface',
    vertices: [
      [-3, 0, 2],
      [3, 0, 2],
      [-1, 0, -3],
      [-2, 5, 1],
    ],
  },
  triangularPyramid: { d: 5, h: 6, kind: 'triangularPyramid', w: 6 },
};

/** What a new stacked part holds, but its id (the mock's cone is 4 high). */
export const NEW_TOPS: Record<TopKind, TopSizes> = {
  cone: { h: 4, kind: 'cone' },
  cuboid: { h: 3, kind: 'cuboid' },
  hemisphere: { kind: 'hemisphere' },
  pyramid: { h: 4, kind: 'pyramid' },
};

/** A new part's id: short, random, in the board's id format. */
export const newPartId = () => crypto.randomUUID().slice(0, 8);

export const newForm = (kind: SolidKind): SolidForm => [
  { ...NEW_PARTS[kind], id: newPartId() },
];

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

// ---------------------------------------------------------------- marks

/** A part's corner by its index (a pyramid's or cone's apex, a sphere's centre
 * too); a part's flat face by its index (a disc counts: a cylinder's bottom 0,
 * top 1). */
export type CornerRef = { corner: number; part: number };
export type FaceRef = { face: number; part: number };

/** A share of an added segment, its crossing with another, or its line
 * through a face plane. Only the plane needs a particular part. */
export type SegmentPoint = { part: number; segment: string } & (
  | { t: number }
  | { other: string }
  | { plane: number }
);

/** A point where it sits on a part: a corner, a share `t` along an edge from its
 * first corner, or a place on a flat face. On a polygon the place is shares
 * along its first and last sides from its first corner; on a disc it is shares
 * of the radius along x and z, so its rim is a place at radius 1 (an angle
 * round it) and its centre (0, 0). */
export type PointRef =
  | SegmentPoint
  | CornerRef
  | { edge: [number, number]; part: number; t: number }
  | (FaceRef & { u: number; v: number });

// Free labels use a fraction of the drawing frame. Attached labels keep
// the same geometric reference as a point, without adding a point or name.
export type TextAt =
  | { part: number; x: number; y: number }
  | Exclude<PointRef, CornerRef | SegmentPoint>;

export type SectionMeasure =
  | 'radius'
  | 'diameter'
  | 'slant'
  | 'distance'
  | 'area';

/** A cutting plane on a round part. Its normal tilts from +Y towards the
 * bearing (+X towards +Z), in degrees. t measures the fraction of the
 * part's extent along the normal, so resizing keeps the relative cut. */
export type SectionAt = {
  bearing: number;
  part: number;
  t: number;
  tilt: number;
};

/** Where a length label sits: on an edge, on a segment mark (by its id), or
 * beside a round side's outline, on the screen's left or right. */
export type LengthAt =
  | { edge: [number, number]; part: number }
  | { segment: string }
  | { part: number; side: 'left' | 'right' };

/** Magnitude selects the spacing. Negative offsets flip the arrows. */
export type Dimension = 1 | 2 | 3 | -1 | -2 | -3;

/** A part a mark stands on: its id and the kind it was made on. */
export type MarkPart = { id: string; kind: SolidKind };

export const SEGMENT_STYLES = ['auto', 'solid', 'dashed', 'dotted'] as const;
export type SegmentPen = {
  style?: (typeof SEGMENT_STYLES)[number];
  weight?: 1 | 2 | 3;
  parallel?: 1 | 2 | 3;
  ticks?: 1 | 2 | 3;
};

/** What the editor adds: a corner's own name, a placed point and its name, a
 * shade or section, a segment joining two points, an angle at a point, the angle
 * between a line and a face, the angle between two faces along their shared
 * edge, and a length label. */
type MarkBody = { size?: number; labelOffset?: [number, number] } & (
  | { at: CornerRef; text: string; leader?: boolean; type: 'name' }
  | { at: PointRef; text: string; leader?: boolean; type: 'point' }
  | { at: TextAt; text: string; type: 'text' }
  | { at: PointRef[]; type: 'shade' }
  | {
      at: SectionAt;
      shaded: boolean;
      type: 'section';
      measure?: SectionMeasure;
      text?: string;
    }
  | {
      at: PointRef[];
      type: 'sectionLabel';
      measure: 'area' | 'distance';
      base?: number;
      text?: string;
    }
  | ({ from: PointRef; to: PointRef; type: 'segment' } & SegmentPen)
  | (AngleStyle &
      (
        | { at: [PointRef, PointRef, PointRef]; text: string; type: 'angle' }
        | {
            face: FaceRef;
            line: [PointRef, PointRef];
            text: string;
            type: 'lineFace';
          }
        | {
            at: [PointRef, PointRef, PointRef, PointRef];
            text: string;
            type: 'planeAngle';
          }
        | { faces: [FaceRef, FaceRef]; text: string; type: 'faceAngle' }
      ))
  | { at: LengthAt; text: string; type: 'length'; dimension?: Dimension }
);

/** A mark as stored: `on` holds the parts it stands on, bottom up, by id with
 * the kind each was made on (a label on a segment, its segment's), and each
 * ref's `part` is its place in `on`. It is drawn while each of those parts is
 * there with that kind, so a kind change keeps it for a change back (Epo
 * 2026-12-05), a part changing or coming off under it leaves it be, and its
 * own part coming off hides it until a lost race or Undo brings the part back
 * (Epo 2026-12-06). A name's id is its corner's (`nameId`), so two renames of
 * one corner are one value. */
export type SolidMark = { id: string; on: MarkPart[] } & MarkBody;
/** A mark with each ref on the solid's parts by their place in the form: what
 * the editor makes and the drawing reads. */
export type PlacedMark = { id: string } & MarkBody;
export type MarkType = SolidMark['type'];

/** Maximum distinct owners, even for a four-point plane angle. */
export const MARK_PARTS_MAX = BOARD_CATALOG.limits.SOLID_MARK_PARTS_MAX;

/** How many marks a card keeps, those hidden with other kinds or removed parts
 * among them: each part's in-view cap. */
export const SOLID_MARKS_KEPT_MAX = SOLID_MARKS_MAX * SOLID_PARTS_MAX;

export const nameId = ({ id, kind }: MarkPart, corner: number) =>
  `name-${id}-${kind}-${corner}`;

/** A ref to a place on one part. */
type PartRef =
  | TextAt
  | PointRef
  | FaceRef
  | SectionAt
  | Extract<LengthAt, { part: number }>;

/** The refs a mark stands on. */
export function refsOf(mark: PlacedMark): PartRef[] {
  switch (mark.type) {
    case 'name':
    case 'point':
    case 'text':
    case 'section':
      return [mark.at];
    case 'segment':
      return [mark.from, mark.to];
    case 'sectionLabel':
    case 'shade':
    case 'planeAngle':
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

/** A mark with each ref put through `to`. */
function withRefs<M extends PlacedMark>(
  mark: M,
  to: <R extends PartRef>(ref: R) => R
): M {
  const moved: PlacedMark = (() => {
    switch (mark.type) {
      case 'name':
        return { ...mark, at: to(mark.at) };
      case 'text':
        return { ...mark, at: to(mark.at) };
      case 'point':
        return { ...mark, at: to(mark.at) };
      case 'section':
        return { ...mark, at: to(mark.at) };
      case 'segment':
        return { ...mark, from: to(mark.from), to: to(mark.to) };
      case 'sectionLabel':
      case 'shade':
        return { ...mark, at: mark.at.map((r) => to(r)) };
      case 'planeAngle':
        return {
          ...mark,
          at: [to(mark.at[0]), to(mark.at[1]), to(mark.at[2]), to(mark.at[3])],
        };
      case 'angle':
        return {
          ...mark,
          at: [to(mark.at[0]), to(mark.at[1]), to(mark.at[2])],
        };
      case 'lineFace':
        return {
          ...mark,
          face: to(mark.face),
          line: [to(mark.line[0]), to(mark.line[1])],
        };
      case 'faceAngle':
        return { ...mark, faces: [to(mark.faces[0]), to(mark.faces[1])] };
      case 'length':
        return 'part' in mark.at ? { ...mark, at: to(mark.at) } : mark;
    }
  })();
  return moved as M;
}

/** A ref on the face where a part of kind `below` meets the part stacked on it,
 * moved across that face, as `mesh.ts` numbers both: `up` from the lower
 * part's top (a box's corners 4 to 7, the edges between them and its face 1; a
 * round part's top disc, its face 1) to the same place on the upper part's
 * bottom (corners 0 to 3, face 0), or back down; null for a ref off the face. */
function across<R extends PartRef>(below: SolidKind, ref: R, up: boolean) {
  const face = topFaceOf(below);
  if (!face) return null;
  if ('face' in ref)
    return ref.face === (up ? 1 : 0) ? { ...ref, face: up ? 0 : 1 } : null;
  if (face !== 'square') return null;
  const onIt = (corner: number) => (up ? corner >= 4 : corner < 4);
  const shift = up ? -4 : 4;
  if ('corner' in ref)
    return onIt(ref.corner) ? { ...ref, corner: ref.corner + shift } : null;
  if ('edge' in ref && ref.edge.every(onIt))
    return { ...ref, edge: [ref.edge[0] + shift, ref.edge[1] + shift] };
  return null;
}

/** A placed mark as stored on the parts it stands on. A place on the face
 * between two parts, caught on the lower one, is stored on the part standing
 * on it unless the mark also uses the lower part off that face (Epo
 * 2026-12-06): a point there goes with a line from the apex above it, a
 * diagonal of that face with the part covering it, a cube's space diagonal
 * stays the cube's. */
export function storedMark(form: SolidForm, mark: PlacedMark): SolidMark {
  let lifted = mark;
  for (let below = 0; below < form.length - 1; below++) {
    const { kind } = form[below];
    const refs = refsOf(lifted).filter(({ part }) => part === below);
    if (!refs.length || refs.some((ref) => !across(kind, ref, true))) continue;
    lifted = withRefs(lifted, (ref) => {
      const up = ref.part === below && across(kind, ref, true);
      return up ? { ...up, part: below + 1 } : ref;
    });
  }
  const parts = [...new Set(refsOf(lifted).map(({ part }) => part))].sort(
    (a, b) => a - b
  );
  const on = parts.map((index) => ({
    id: form[index].id,
    kind: form[index].kind,
  }));
  const stored: SolidMark = {
    ...withRefs(lifted, (ref) => ({ ...ref, part: parts.indexOf(ref.part) })),
    on,
  };
  return stored.type === 'name'
    ? { ...stored, id: nameId(on[0], stored.at.corner) }
    : stored;
}

/** The marks drawn on a form: each whose parts are all there with the kinds it
 * was made on, its refs put on the form's parts. A place on a stacked part's
 * bottom is put on the same place on the top of the part below, where the
 * editor catches it. */
export function placedMarks(
  form: SolidForm,
  marks: readonly SolidMark[]
): PlacedMark[] {
  const at = new Map(form.map((part, index) => [part.id, index]));
  return marks.flatMap(({ on, ...mark }) => {
    const parts = on.map(({ id, kind }) => {
      const index = at.get(id);
      return index !== undefined && form[index].kind === kind ? index : -1;
    });
    if (parts.includes(-1)) return [];
    return [
      withRefs(mark, (ref) => {
        const part = parts[ref.part];
        const down = part > 0 && across(form[part - 1].kind, ref, false);
        return down ? { ...down, part: part - 1 } : { ...ref, part };
      }),
    ];
  });
}

/** What Clear all leaves: the marks kept for a change back, each on parts
 * all still there, one with another kind. Those shown and those of removed
 * parts go. */
export function clearedMarks(form: SolidForm, marks: readonly SolidMark[]) {
  const kinds = new Map(form.map(({ id, kind }) => [id, kind]));
  return marks.filter(
    ({ on }) =>
      on.every(({ id }) => kinds.has(id)) &&
      on.some(({ id, kind }) => kinds.get(id) !== kind)
  );
}

const { SOLID_VERTICES_MAX: CORNERS_MAX, SOLID_FACES_MAX: FACES_MAX } =
  BOARD_CATALOG.limits;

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
  keysAre(value, ['id', 'kind', ...sizes]) &&
  sizes.every((key) => isSize(value[key]));

/** Ids in the board's format (`isId`), none twice. */
const areIds = (ids: unknown[], isId: (value: unknown) => boolean) =>
  ids.every(isId) && new Set(ids).size === ids.length;

/** Kinds bottom up: a solid's, then up to the cap of parts, each one a top
 * below it takes. */
const isStack = (kinds: unknown): kinds is SolidKind[] =>
  Array.isArray(kinds) &&
  kinds.length >= 1 &&
  kinds.length <= SOLID_PARTS_MAX &&
  isSolidKind(kinds[0]) &&
  kinds.every((kind, i) => !i || fitsOn(kinds[i - 1], kind));

/** A stored form: a stack of parts, each with its own id in `isId`, the
 * board's id format, the bottom one with exactly its sizes, each above it with
 * exactly its own height. */
export function isSolidForm(
  value: unknown,
  isId: (value: unknown) => boolean
): value is SolidForm {
  if (!(Array.isArray(value) && value.every(isObject))) return false;
  const kinds = value.map(({ kind }) => kind);
  if (
    !(
      isStack(kinds) &&
      areIds(
        value.map(({ id }) => id),
        isId
      )
    )
  )
    return false;
  const [base, ...tops] = value;
  if (base.kind === 'surface')
    return (
      keysAre(base, [
        'id',
        'kind',
        'vertices',
        'faces',
        ...('net' in base ? ['net'] : 'discarded' in base ? ['discarded'] : []),
      ]) &&
      validSurface(base.vertices, base.faces) &&
      (!('discarded' in base) || validDiscarded(base.discarded)) &&
      (!('net' in base) ||
        (Array.isArray(base.faces) && validNet(base.net, base.faces)))
    );
  return (
    holds(base, SIZE_KEYS[kinds[0]]) &&
    tops.every((top, i) => holds(top, TOP_SIZE_KEYS[kinds[i + 1] as TopKind]))
  );
}

const NET_LETTER = /^[A-Z]$/;
function validNet(net: unknown, faces: number[][]) {
  const count = faces.length;
  if (
    !isObject(net) ||
    !keysAre(net, [
      'vertices',
      'faces',
      'parents',
      'open',
      ...('labels' in net ? ['labels'] : []),
      ...('showLabels' in net ? ['showLabels'] : []),
    ])
  )
    return false;
  return (
    Array.isArray(net.faces) &&
    Array.isArray(net.vertices) &&
    validSurface(net.vertices, net.faces) &&
    netOrigins(faces, net.faces) !== null &&
    (!('showLabels' in net) || typeof net.showLabels === 'boolean') &&
    (!('labels' in net) ||
      (Array.isArray(net.labels) &&
        net.labels.length === net.vertices.length &&
        net.labels.every(
          (label) => typeof label === 'string' && NET_LETTER.test(label)
        ))) &&
    Array.isArray(net.parents) &&
    net.parents.length === count &&
    net.parents.every((p) => isIndex(p, count)) &&
    net.parents.filter((p, i) => p === i).length === 1 &&
    typeof net.open === 'number' &&
    Number.isInteger(net.open) &&
    net.open >= 1 &&
    net.open <= BOARD_CATALOG.limits.SOLID_NET_OPEN_MAX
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
const isCornerPair = (value: unknown, max: number) =>
  Array.isArray(value) &&
  value.length === 2 &&
  value.every((corner) => isIndex(corner, max)) &&
  value[0] !== value[1];
const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= SOLID_TEXT_MAX;

/** The mark checks, given how many parts its `on` holds and the board's id
 * format. */
function refChecks(
  parts: number,
  isId: (value: unknown) => boolean,
  custom: boolean
) {
  const corners = custom ? CORNERS_MAX : 8;
  const faces = custom ? FACES_MAX : 6;
  const isPart = (value: unknown) => isIndex(value, parts);
  const isCorner = (value: unknown): value is CornerRef =>
    isObject(value) &&
    keysAre(value, ['corner', 'part']) &&
    isPart(value.part) &&
    isIndex(value.corner, corners);
  const isFace = (value: unknown) =>
    isObject(value) &&
    keysAre(value, ['face', 'part']) &&
    isPart(value.part) &&
    isIndex(value.face, faces);
  const isPoint = (value: unknown) => {
    if (!isObject(value)) return false;
    if ('segment' in value) {
      if (!isPart(value.part) || !isId(value.segment)) return false;
      if ('other' in value)
        return (
          keysAre(value, ['part', 'segment', 'other']) &&
          isId(value.other) &&
          value.other !== value.segment
        );
      if ('plane' in value)
        return (
          keysAre(value, ['part', 'segment', 'plane']) &&
          isIndex(value.plane, faces)
        );
      return keysAre(value, ['part', 'segment', 't']) && isShare(value.t, 0);
    }
    if ('corner' in value) return isCorner(value);
    if ('edge' in value)
      return (
        keysAre(value, ['edge', 'part', 't']) &&
        isPart(value.part) &&
        isCornerPair(value.edge, corners) &&
        isShare(value.t, 0)
      );
    return (
      keysAre(value, ['face', 'part', 'u', 'v']) &&
      isPart(value.part) &&
      isIndex(value.face, faces) &&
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
      isCornerPair(value.edge, corners)
    );
  };
  const isTriple = (
    value: unknown,
    fits: (one: unknown) => boolean,
    n: number
  ) => Array.isArray(value) && value.length === n && value.every(fits);
  return { isCorner, isFace, isLengthAt, isPoint, isTriple };
}

/** A part a mark stands on, by id with a kind. */
const isMarkPart = (value: unknown, isId: (value: unknown) => boolean) =>
  isObject(value) &&
  keysAre(value, ['id', 'kind']) &&
  isId(value.id) &&
  isSolidKind(value.kind);

/** A stored mark, by its type's keys and its refs' ranges: `on` up to three
 * parts, each named once, ids (its parts', a length label's segment) in
 * `isId`, the board's id format. Which corners and faces its parts have, and
 * whether they are there at all, is the drawing's to read. */
export function isSolidMark(
  mark: Record<string, unknown>,
  isId: (value: unknown) => boolean
) {
  const { on } = mark;
  if (
    !(
      Array.isArray(on) &&
      on.length >= 1 &&
      on.length <= MARK_PARTS_MAX &&
      on.every((part) => isMarkPart(part, isId)) &&
      areIds(
        on.map(({ id }) => id),
        isId
      )
    )
  )
    return false;
  const { isCorner, isFace, isLengthAt, isPoint, isTriple } = refChecks(
    on.length,
    isId,
    on.length === 1 && on[0].kind === 'surface'
  );
  const hasLeader = Object.hasOwn(mark, 'leader');
  if (
    hasLeader &&
    (typeof mark.leader !== 'boolean' ||
      (mark.type !== 'point' && mark.type !== 'name'))
  )
    return false;
  const hasOffset = Object.hasOwn(mark, 'labelOffset');
  if (
    hasOffset &&
    (!Array.isArray(mark.labelOffset) ||
      mark.labelOffset.length !== 2 ||
      !mark.labelOffset.every(
        (d) => typeof d === 'number' && Math.abs(d) <= LABEL_OFFSET_MAX
      ))
  )
    return false;
  const angleKeys = ['arcScale', 'labelDistance'].filter((key) =>
    Object.hasOwn(mark, key)
  );
  if (
    angleKeys.length &&
    (!['angle', 'lineFace', 'faceAngle', 'planeAngle'].includes(
      String(mark.type)
    ) ||
      !angleKeys.every(
        (key) =>
          typeof mark[key] === 'number' && ANGLE_SCALES.includes(mark[key])
      ))
  )
    return false;
  const hasSize = Object.hasOwn(mark, 'size');
  if (
    (hasSize || hasOffset) &&
    (mark.type === 'segment' ||
      mark.type === 'shade' ||
      (mark.type === 'section' && !mark.measure))
  )
    return false;
  if (
    hasSize &&
    (typeof mark.size !== 'number' ||
      !Number.isInteger(mark.size) ||
      mark.size < BOARD_CATALOG.limits.TEXT_SIZE_MIN ||
      mark.size > BOARD_CATALOG.limits.TEXT_SIZE_MAX)
  )
    return false;
  const keys = (...rest: string[]) =>
    keysAre(mark, [
      'id',
      'on',
      ...rest,
      ...(hasSize ? ['size'] : []),
      ...(hasOffset ? ['labelOffset'] : []),
      ...angleKeys,
      ...(hasLeader ? ['leader'] : []),
    ]);
  const labelKeys = () => (Object.hasOwn(mark, 'text') ? ['text'] : []);
  const validLabel = () =>
    !Object.hasOwn(mark, 'text') || (isText(mark.text) && mark.text.length > 0);
  switch (mark.type) {
    case 'name':
      return (
        keys('at', 'text', 'type') &&
        isCorner(mark.at) &&
        on.length === 1 &&
        mark.id === nameId(on[0], mark.at.corner) &&
        isText(mark.text)
      );
    case 'point':
      return (
        keys('at', 'text', 'type') && isPoint(mark.at) && isText(mark.text)
      );
    case 'text': {
      const { at } = mark;
      return (
        keys('at', 'text', 'type') &&
        on.length === 1 &&
        isText(mark.text) &&
        mark.text.length > 0 &&
        isObject(at) &&
        ('x' in at
          ? !hasOffset &&
            keysAre(at, ['part', 'x', 'y']) &&
            at.part === 0 &&
            isShare(at.x, 0) &&
            isShare(at.y, 0)
          : !('corner' in at) && !('segment' in at) && isPoint(at))
      );
    }
    case 'section': {
      const { at } = mark;
      return (
        keys(
          'at',
          'shaded',
          'type',
          ...(Object.hasOwn(mark, 'measure') ? ['measure'] : []),
          ...labelKeys()
        ) &&
        validLabel() &&
        on.length === 1 &&
        isRoundKind(on[0].kind) &&
        typeof mark.shaded === 'boolean' &&
        isObject(at) &&
        keysAre(at, ['part', 't', 'tilt', 'bearing']) &&
        at.part === 0 &&
        typeof at.t === 'number' &&
        at.t > 0 &&
        at.t < 1 &&
        typeof at.tilt === 'number' &&
        at.tilt >= 0 &&
        at.tilt <= 90 &&
        typeof at.bearing === 'number' &&
        Math.abs(at.bearing) <= 180 &&
        ((!Object.hasOwn(mark, 'measure') && !Object.hasOwn(mark, 'text')) ||
          mark.measure === 'area' ||
          mark.measure === 'distance' ||
          (mark.measure === 'slant' &&
            at.tilt === 0 &&
            (on[0].kind === 'cone' || on[0].kind === 'frustum')) ||
          ((mark.measure === 'radius' || mark.measure === 'diameter') &&
            (at.tilt === 0 ||
              on[0].kind === 'sphere' ||
              on[0].kind === 'hemisphere')))
      );
    }
    case 'sectionLabel':
      return (
        on.length === 1 &&
        !isRoundKind(on[0].kind) &&
        keys(
          'at',
          'type',
          'measure',
          ...(mark.measure === 'distance' ? ['base'] : []),
          ...labelKeys()
        ) &&
        validLabel() &&
        (mark.measure === 'area' ||
          (mark.measure === 'distance' &&
            isFace({ face: mark.base, part: 0 }))) &&
        Array.isArray(mark.at) &&
        mark.at.length >= 3 &&
        mark.at.length <= BOARD_CATALOG.limits.SOLID_FACE_CORNERS_MAX &&
        mark.at.every(isPoint)
      );
    case 'shade':
      return (
        keys('at', 'type') &&
        Array.isArray(mark.at) &&
        mark.at.length >= 3 &&
        mark.at.length <= BOARD_CATALOG.limits.SOLID_FACE_CORNERS_MAX &&
        mark.at.every(isPoint)
      );
    case 'segment':
      return (
        keys(
          'from',
          'to',
          'type',
          ...['style', 'weight', 'parallel', 'ticks'].filter((key) =>
            Object.hasOwn(mark, key)
          )
        ) &&
        isPoint(mark.from) &&
        isPoint(mark.to) &&
        (!('style' in mark) ||
          SEGMENT_STYLES.some((value) => value === mark.style)) &&
        ['weight', 'parallel', 'ticks'].every(
          (key) =>
            !(key in mark) ||
            mark[key] === 1 ||
            mark[key] === 2 ||
            mark[key] === 3
        )
      );
    case 'planeAngle':
    case 'angle':
      return (
        keys('at', 'text', 'type') &&
        isTriple(mark.at, isPoint, mark.type === 'planeAngle' ? 4 : 3) &&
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
        keys(
          'at',
          'text',
          'type',
          ...('dimension' in mark ? ['dimension'] : [])
        ) &&
        isLengthAt(mark.at) &&
        isText(mark.text) &&
        (!('dimension' in mark) ||
          (typeof mark.dimension === 'number' &&
            [1, 2, 3].includes(Math.abs(mark.dimension))))
      );
    default:
      return false;
  }
}
