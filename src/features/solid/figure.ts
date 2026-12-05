import { BOARD_CATALOG } from '@/api/board.generated';

/* A solid card's drawing (Epo 2026-12-05, B1/R1/P1): a cube, cuboid, triangular
 * prism, square pyramid, cylinder, cone or sphere at its stored turn, in parallel
 * projection. Faces face the viewer by their outward normals; a sharp edge is
 * hidden only when every face beside it faces away, a smooth one (a cylinder's or
 * cone's side) is drawn only where it is the outline. One drawing for the board's
 * card, its editor, Look around, the stamp that follows the pointer and the saved
 * board's preview, so none of them disagree. No BlockSuite here. */

export type Vec = [number, number];
export type Vec3 = [number, number, number];
export type Box = { h: number; w: number; x: number; y: number };

export const SOLID_KINDS = [
  'cube',
  'cuboid',
  'prism',
  'pyramid',
  'cylinder',
  'cone',
  'sphere',
] as const;
export type SolidKind = (typeof SOLID_KINDS)[number];

/** A solid's kind and sizes, stored as one value so a kind and sizes never come
 * from two people's edits apart. */
export type SolidForm =
  | { a: number; kind: 'cube' }
  | { d: number; h: number; kind: 'cuboid'; w: number }
  | { h: number; kind: 'prism'; l: number; w: number }
  | { h: number; kind: 'pyramid'; w: number }
  | { h: number; kind: 'cylinder' | 'cone'; r: number }
  | { kind: 'sphere'; r: number };
export type SizeKey = 'a' | 'd' | 'h' | 'l' | 'r' | 'w';

/** Each kind's sizes, in the editor's order. */
export const SIZE_KEYS = {
  cone: ['r', 'h'],
  cube: ['a'],
  cuboid: ['w', 'd', 'h'],
  cylinder: ['r', 'h'],
  prism: ['w', 'h', 'l'],
  pyramid: ['w', 'h'],
  sphere: ['r'],
} as const satisfies Record<SolidKind, readonly SizeKey[]>;

/** One of a form's sizes. */
export const sizeOf = (form: SolidForm, key: SizeKey) =>
  (form as Partial<Record<SizeKey, number>>)[key];

/** What a new solid of each kind holds. */
export const NEW_FORMS: Record<SolidKind, SolidForm> = {
  cone: { h: 6, kind: 'cone', r: 3 },
  cube: { a: 4, kind: 'cube' },
  cuboid: { d: 4, h: 3, kind: 'cuboid', w: 6 },
  cylinder: { h: 6, kind: 'cylinder', r: 2.5 },
  prism: { h: 4, kind: 'prism', l: 7, w: 5 },
  pyramid: { h: 6, kind: 'pyramid', w: 5 },
  sphere: { kind: 'sphere', r: 3 },
};

export const {
  SOLID_MARKS_MAX,
  SOLID_SIZE_MAX,
  SOLID_SIZE_MIN,
  SOLID_TEXT_MAX,
} = BOARD_CATALOG.limits;
/** A size field's step in the editor. */
export const SIZE_STEP = 0.5;

/** The turn: about the upright axis, then towards or away from the viewer, in
 * degrees. Pitch stops short of straight down, where yaw would mean nothing. */
export type Turn = { pitch: number; yaw: number };
export const PITCH_MAX = 89.9;
export const DEFAULT_TURN: Turn = { pitch: 24, yaw: -34 };
export const VIEWS = {
  front: { pitch: 0, yaw: 0 },
  side: { pitch: 0, yaw: -90 },
  top: { pitch: PITCH_MAX, yaw: 0 },
} satisfies Record<string, Turn>;
/** A drag's turn: half a degree a pixel. */
export const TURN_PER_PIXEL = 0.5;

/** A turn kept in range: yaw within a turn either way, pitch short of the poles. */
export const settledTurn = ({ pitch, yaw }: Turn): Turn => ({
  pitch: Math.max(-PITCH_MAX, Math.min(PITCH_MAX, pitch)),
  yaw: ((((yaw + 180) % 360) + 360) % 360) - 180,
});

/** How edges behind the solid show: dashed (the textbook's way), not at all, or
 * as the others. */
export const HIDDEN_EDGES = ['dashed', 'hidden', 'shown'] as const;
export type HiddenEdges = (typeof HIDDEN_EDGES)[number];

/** A corner by its index, or the middle of the edge between two corners. */
export type PointRef = number | [number, number];
/** What the editor adds: a corner's own name, a segment joining two points, an
 * angle at the middle of three corners, and an edge's length label. Each holds
 * the kind it was made on and is drawn on that kind only, so a kind change
 * keeps it for a change back (Epo 2026-12-05). A name's id is its kind's
 * corner's (`nameId`), so two renames of one corner are one value. */
export type SolidMark = { kind: SolidKind } & (
  | { at: number; id: string; text: string; type: 'name' }
  | { from: PointRef; id: string; to: PointRef; type: 'segment' }
  | { at: [number, number, number]; id: string; text: string; type: 'angle' }
  | { edge: [number, number]; id: string; text: string; type: 'length' }
);
export const nameId = (kind: SolidKind, corner: number) =>
  `name-${kind}-${corner}`;

/** The most corners a kind has (a cuboid's); a mark names none past them. */
export const CORNERS_MAX = 8;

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

/** A stored form: a kind and exactly its sizes, each in range. */
export function isSolidForm(value: unknown): value is SolidForm {
  if (!(isObject(value) && isSolidKind(value.kind))) return false;
  const sizes: readonly string[] = SIZE_KEYS[value.kind];
  return (
    keysAre(value, ['kind', ...sizes]) &&
    sizes.every((key) => isSize(value[key]))
  );
}

const isCorner = (value: unknown): value is number =>
  Number.isInteger(value) &&
  (value as number) >= 0 &&
  (value as number) < CORNERS_MAX;
const isPair = (value: unknown) =>
  Array.isArray(value) &&
  value.length === 2 &&
  value.every(isCorner) &&
  value[0] !== value[1];
const isPoint = (value: unknown) => isCorner(value) || isPair(value);
const isText = (value: unknown) =>
  typeof value === 'string' && value.length <= SOLID_TEXT_MAX;

/** A stored mark, by its kind and its type's keys: which corners the kind has
 * is the drawing's to read. */
export function isSolidMark(mark: Record<string, unknown>) {
  if (!isSolidKind(mark.kind)) return false;
  switch (mark.type) {
    case 'name':
      return (
        keysAre(mark, ['at', 'id', 'kind', 'text', 'type']) &&
        isCorner(mark.at) &&
        mark.id === nameId(mark.kind, mark.at) &&
        isText(mark.text)
      );
    case 'segment':
      return (
        keysAre(mark, ['from', 'id', 'kind', 'to', 'type']) &&
        isPoint(mark.from) &&
        isPoint(mark.to)
      );
    case 'angle':
      return (
        keysAre(mark, ['at', 'id', 'kind', 'text', 'type']) &&
        Array.isArray(mark.at) &&
        mark.at.length === 3 &&
        mark.at.every(isCorner) &&
        new Set(mark.at).size === 3 &&
        isText(mark.text)
      );
    case 'length':
      return (
        keysAre(mark, ['edge', 'id', 'kind', 'text', 'type']) &&
        isPair(mark.edge) &&
        isText(mark.text)
      );
    default:
      return false;
  }
}

// ---------------------------------------------------------------- the mesh

const D = Math.PI / 180;
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const length3 = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const unit = (a: Vec3) => mul(a, 1 / (length3(a) || 1));
const mean = (points: Vec3[]) =>
  mul(points.reduce(add, [0, 0, 0]), 1 / (points.length || 1));

/** A point of the solid as the viewer sees it: x right, y up, z towards them. */
export function turned(p: Vec3, { pitch, yaw }: Turn): Vec3 {
  const cy = Math.cos(yaw * D);
  const sy = Math.sin(yaw * D);
  const x = p[0] * cy + p[2] * sy;
  const z = -p[0] * sy + p[2] * cy;
  const y = p[1];
  const cp = Math.cos(pitch * D);
  const sp = Math.sin(pitch * D);
  return [x, y * cp - z * sp, y * sp + z * cp];
}

/** Sides of a curved solid's rims. */
const RIM = 48;
/** Steps round a sphere's equator. */
const EQUATOR = 72;

/** The solid's corners (the named ones first), faces and smooth edges, centred
 * on its middle. `names` holds the named points' letters: a cuboid's ABCD below
 * and EFGH above, a prism's ABC in front and DEF behind, a pyramid's ABCD and V,
 * a sphere's centre O; a cylinder or cone has none. */
export type Mesh = {
  faces: number[][];
  names: readonly string[];
  smooth: Set<string>;
  vertices: Vec3[];
};

export const edgeKey = (a: number, b: number) =>
  a < b ? `${a}-${b}` : `${b}-${a}`;

export function meshOf(form: SolidForm): Mesh {
  const vertices: Vec3[] = [];
  const faces: number[][] = [];
  const smooth = new Set<string>();
  const ring = (y: number, r: number) => {
    for (let i = 0; i < RIM; i++) {
      const t = (i / RIM) * Math.PI * 2;
      vertices.push([r * Math.cos(t), y, r * Math.sin(t)]);
    }
  };
  const around = [...new Array(RIM).keys()];
  switch (form.kind) {
    case 'cube':
    case 'cuboid': {
      const [w, h, z] =
        form.kind === 'cube'
          ? [form.a, form.a, form.a]
          : [form.w, form.h, form.d];
      const base: Vec3[] = [
        [-w / 2, -h / 2, z / 2],
        [w / 2, -h / 2, z / 2],
        [w / 2, -h / 2, -z / 2],
        [-w / 2, -h / 2, -z / 2],
      ];
      vertices.push(...base, ...base.map(([x, , zz]): Vec3 => [x, h / 2, zz]));
      faces.push(
        [0, 1, 2, 3],
        [4, 5, 6, 7],
        [0, 1, 5, 4],
        [3, 2, 6, 7],
        [0, 3, 7, 4],
        [1, 2, 6, 5]
      );
      return { faces, names: [...'ABCDEFGH'], smooth, vertices };
    }
    case 'prism': {
      const { h, l, w } = form;
      const end: Vec[] = [
        [-w / 2, -h / 2],
        [w / 2, -h / 2],
        [0, h / 2],
      ];
      vertices.push(
        ...end.map(([x, y]): Vec3 => [x, y, l / 2]),
        ...end.map(([x, y]): Vec3 => [x, y, -l / 2])
      );
      faces.push(
        [0, 1, 2],
        [3, 4, 5],
        [0, 1, 4, 3],
        [1, 2, 5, 4],
        [2, 0, 3, 5]
      );
      return { faces, names: [...'ABCDEF'], smooth, vertices };
    }
    case 'pyramid': {
      const { h, w } = form;
      for (const [x, z] of [
        [-w / 2, w / 2],
        [w / 2, w / 2],
        [w / 2, -w / 2],
        [-w / 2, -w / 2],
      ])
        vertices.push([x, -h / 3, z]);
      vertices.push([0, (2 * h) / 3, 0]);
      faces.push([0, 1, 2, 3], [0, 1, 4], [1, 2, 4], [2, 3, 4], [3, 0, 4]);
      return { faces, names: [...'ABCDV'], smooth, vertices };
    }
    case 'cylinder': {
      const { h, r } = form;
      ring(-h / 2, r);
      ring(h / 2, r);
      faces.push(
        around,
        around.map((i) => RIM + i)
      );
      for (const i of around) {
        const j = (i + 1) % RIM;
        faces.push([i, j, RIM + j, RIM + i]);
        smooth.add(edgeKey(i, RIM + i));
      }
      return { faces, names: [], smooth, vertices };
    }
    case 'cone': {
      const { h, r } = form;
      ring(-h / 3, r);
      vertices.push([0, (2 * h) / 3, 0]);
      faces.push(around);
      for (const i of around) {
        faces.push([i, (i + 1) % RIM, RIM]);
        smooth.add(edgeKey(i, RIM));
      }
      return { faces, names: [], smooth, vertices };
    }
    case 'sphere':
      return { faces, names: ['O'], smooth, vertices: [[0, 0, 0]] };
  }
}

// ---------------------------------------------------------------- the view

/** The solid fitted in a frame: by its outline as turned (`box`, a card's, so it
 * fills its card), or by the ball round it (`ball`, the editor's, so it keeps its
 * size as it turns). */
export type Fit = 'ball' | 'box';

/** The solid on the screen: each vertex, which faces face the viewer, its edges
 * with the faces beside them, and its middle. */
export type Projection = {
  centre: Vec;
  edges: Map<string, { a: number; b: number; faces: number[] }>;
  form: SolidForm;
  mesh: Mesh;
  /** A point of the solid, unturned, on the screen. */
  onScreen: (p: Vec3) => Vec;
  points: Vec[];
  /** Screen pixels per unit of size. */
  scale: number;
  shown: boolean[];
  turn: Turn;
};

export function project(
  form: SolidForm,
  turn: Turn,
  frame: Box,
  fit: Fit,
  /** Room left round it, for names and lengths. */
  pad: number
): Projection {
  const mesh = meshOf(form);
  const { faces, vertices } = mesh;
  const centroid = mean(vertices);
  const seen = vertices.map((p) => turned(p, turn));
  let scale: number;
  let middle: Vec;
  const roomW = frame.w - 2 * pad;
  const roomH = frame.h - 2 * pad;
  if (form.kind === 'sphere') {
    scale = Math.min(roomW, roomH) / (2 * form.r);
    middle = [0, 0];
  } else if (fit === 'box') {
    const xs = seen.map((p) => p[0]);
    const ys = seen.map((p) => p[1]);
    const [x0, x1, y0, y1] = [
      Math.min(...xs),
      Math.max(...xs),
      Math.min(...ys),
      Math.max(...ys),
    ];
    scale = Math.min(roomW / (x1 - x0 || 1), roomH / (y1 - y0 || 1));
    middle = [(x0 + x1) / 2, (y0 + y1) / 2];
  } else {
    const radius = Math.max(...vertices.map((p) => length3(sub(p, centroid))));
    scale = Math.min(roomW, roomH) / (2 * radius);
    const [x, y] = turned(centroid, turn);
    middle = [x, y];
  }
  scale = Math.max(scale, 0);
  const cx = frame.x + frame.w / 2;
  const cy = frame.y + frame.h / 2;
  const toScreen = ([x, y]: Vec3): Vec => [
    cx + scale * (x - middle[0]),
    cy - scale * (y - middle[1]),
  ];
  // Each face's outward normal, by the side away from the middle.
  const shown = faces.map((face) => {
    const [a, b, c] = face.map((i) => vertices[i]);
    let normal = cross(sub(b, a), sub(c, a));
    const middleOfFace = mean(face.map((i) => vertices[i]));
    if (dot(normal, sub(middleOfFace, centroid)) < 0) normal = mul(normal, -1);
    return turned(normal, turn)[2] > 1e-9;
  });
  const edges: Projection['edges'] = new Map();
  faces.forEach((face, f) => {
    face.forEach((a, k) => {
      const b = face[(k + 1) % face.length];
      const key = edgeKey(a, b);
      let edge = edges.get(key);
      if (!edge) {
        edge = { a, b, faces: [] };
        edges.set(key, edge);
      }
      edge.faces.push(f);
    });
  });
  return {
    centre: toScreen(turned(centroid, turn)),
    edges,
    form,
    mesh,
    onScreen: (p) => toScreen(turned(p, turn)),
    points: seen.map(toScreen),
    scale,
    shown,
    turn,
  };
}

/** Edges joined end to end, so a dashed rim of many short pieces dashes as one
 * line. */
export function chain(pairs: [number, number][]) {
  const ends = new Map<number, number[]>();
  pairs.forEach(([a, b], k) => {
    for (const v of [a, b]) {
      const at = ends.get(v);
      if (at) at.push(k);
      else ends.set(v, [k]);
    }
  });
  const used = pairs.map(() => false);
  const runs: number[][] = [];
  pairs.forEach(([a, b], k) => {
    if (used[k]) return;
    used[k] = true;
    const run = [a, b];
    for (const last of [true, false]) {
      let at = (last ? run.at(-1) : run[0]) as number;
      for (;;) {
        const next = ends.get(at)?.find((j) => !used[j]);
        if (next === undefined) break;
        used[next] = true;
        const other = pairs[next][0] === at ? pairs[next][1] : pairs[next][0];
        if (last) run.push(other);
        else run.unshift(other);
        at = other;
      }
    }
    runs.push(run);
  });
  return runs;
}

/** How many of the mesh's points take names and marks: a polyhedron's corners, a
 * sphere's centre; none on a cylinder or cone. */
export const namedPoints = ({ mesh }: Projection) => mesh.names.length;

/** A mark's point in the solid, or null where this kind has no such point (the
 * board rules check corners up to a cuboid's only). */
export function pointOf(p: Projection, ref: PointRef): Vec3 | null {
  const count = namedPoints(p);
  const { vertices } = p.mesh;
  if (typeof ref === 'number') return ref < count ? vertices[ref] : null;
  const [a, b] = ref;
  if (!(a < count && b < count && p.edges.has(edgeKey(a, b)))) return null;
  return mul(add(vertices[a], vertices[b]), 0.5);
}

/** The edges a length label or a midpoint may sit on: a polyhedron's. */
export const markableEdges = (p: Projection) =>
  namedPoints(p) > 1 ? [...p.edges.values()] : [];

/** The faces a point lies on: a corner's, or an edge's two. */
function facesOf(p: Projection, ref: PointRef) {
  const { faces } = p.mesh;
  const ids = typeof ref === 'number' ? [ref] : ref;
  return faces.flatMap((face, f) =>
    ids.every((i) => face.includes(i)) ? f : []
  );
}

/** A label's place: `by` pixels out from the solid's middle on the screen. */
function away(p: Projection, [x, y]: Vec, by: number): Vec {
  const dx = x - p.centre[0];
  const dy = y - p.centre[1];
  const m = Math.hypot(dx, dy) || 1;
  return [x + (dx / m) * by, y + (dy / m) * by];
}
const NAME_OUT = 15;
const LENGTH_OUT = 30;

/** Where an edge's length label sits, or null for no such edge. */
export function lengthLabelAt(p: Projection, edge: [number, number]) {
  const middle = pointOf(p, edge);
  return middle ? away(p, p.onScreen(middle), LENGTH_OUT) : null;
}
/** An angle's arc, as a share of its shorter arm, and its label's distance. */
const ARC_SHARE = 0.125;
const ANGLE_LABEL_OUT = 1.9;
const ARC_STEPS = 16;

export type FigureMark = {
  /** An angle's arc. */
  arc?: Vec[];
  /** A segment behind the solid, dashed as its hidden edges are. */
  dashed?: boolean;
  id: string;
  label?: { at: Vec; text: string };
  /** A segment. */
  line?: [Vec, Vec];
  type: 'angle' | 'length' | 'segment';
};

/** What is drawn, on the screen: the edges in view (each run one line), those
 * behind, a sphere's outline, the corners' names and the marks. */
export type Figure = {
  circle: { at: Vec; r: number } | null;
  edges: Vec[][];
  hidden: Vec[][];
  marks: FigureMark[];
  names: { at: Vec; corner: number; text: string }[];
};

/** The solid and the marks made on its kind. */
export function figureOf(
  p: Projection,
  look: HiddenEdges,
  stored: readonly SolidMark[]
): Figure {
  const { form, mesh, points, shown } = p;
  const marks = stored.filter(({ kind }) => kind === form.kind);
  const edges: Vec[][] = [];
  const hidden: Vec[][] = [];
  let circle: Figure['circle'] = null;
  if (form.kind === 'sphere') {
    circle = { at: p.centre, r: form.r * p.scale };
    // The equator in runs on either side, each one line so its dashes run on.
    let run: Vec[] = [];
    let front: boolean | null = null;
    const close = () => {
      if (run.length < 2) return;
      if (front) edges.push(run);
      else if (look === 'dashed') hidden.push(run);
    };
    const at = (i: number): Vec3 => {
      const t = (i / EQUATOR) * Math.PI * 2;
      return [form.r * Math.cos(t), 0, form.r * Math.sin(t)];
    };
    for (let i = 0; i < EQUATOR; i++) {
      const [a, b] = [at(i), at(i + 1)];
      const facing =
        turned(a, p.turn)[2] + turned(b, p.turn)[2] >= 0 || look === 'shown';
      if (facing !== front) {
        close();
        run = [p.onScreen(a)];
        front = facing;
      }
      run.push(p.onScreen(b));
    }
    close();
  } else {
    const ahead: [number, number][] = [];
    const behind: [number, number][] = [];
    for (const [key, { a, b, faces }] of p.edges) {
      if (mesh.smooth.has(key)) {
        if (faces.length === 2 && shown[faces[0]] !== shown[faces[1]])
          ahead.push([a, b]);
        continue;
      }
      if (faces.some((f) => shown[f]) || look === 'shown') ahead.push([a, b]);
      else if (look === 'dashed') behind.push([a, b]);
    }
    const lines = (pairs: [number, number][]) =>
      chain(pairs).map((run) => run.map((i) => points[i]));
    edges.push(...lines(ahead));
    hidden.push(...lines(behind));
  }

  const renamed = new Map<number, string>();
  for (const mark of marks)
    if (mark.type === 'name') renamed.set(mark.at, mark.text);
  const names = mesh.names.flatMap((letter, corner) => {
    const text = renamed.get(corner) ?? letter;
    if (!text) return [];
    const at: Vec =
      form.kind === 'sphere'
        ? [p.centre[0] + 12, p.centre[1] - 10]
        : away(p, points[corner], NAME_OUT);
    return [{ at, corner, text }];
  });

  const drawn = marks.flatMap((mark): FigureMark[] => {
    switch (mark.type) {
      case 'segment': {
        const from = pointOf(p, mark.from);
        const to = pointOf(p, mark.to);
        if (!(from && to) || length3(sub(from, to)) < 1e-9) return [];
        // One lying in a face dashes while that face faces away; one through the
        // inside is drawn whole (the mock's AG and AC).
        const onFace = facesOf(p, mark.from).filter((f) =>
          facesOf(p, mark.to).includes(f)
        );
        const behind =
          onFace.length > 0 &&
          !onFace.some((f) => shown[f]) &&
          look !== 'shown';
        if (behind && look === 'hidden') return [];
        return [
          {
            dashed: behind,
            id: mark.id,
            line: [p.onScreen(from), p.onScreen(to)],
            type: 'segment',
          },
        ];
      }
      case 'angle': {
        const [a, v, b] = mark.at.map((corner) => pointOf(p, corner));
        if (!(a && v && b)) return [];
        const armA = sub(a, v);
        const armB = sub(b, v);
        const u = unit(armA);
        const w = unit(armB);
        if (length3(add(u, w)) < 1e-6) return [];
        const rho = ARC_SHARE * Math.min(length3(armA), length3(armB));
        const arc: Vec[] = [];
        for (let i = 0; i <= ARC_STEPS; i++) {
          const t = i / ARC_STEPS;
          arc.push(
            p.onScreen(add(v, mul(unit(add(mul(u, 1 - t), mul(w, t))), rho)))
          );
        }
        const at = p.onScreen(
          add(v, mul(unit(add(u, w)), rho * ANGLE_LABEL_OUT))
        );
        return [
          {
            arc,
            id: mark.id,
            label: mark.text ? { at, text: mark.text } : undefined,
            type: 'angle',
          },
        ];
      }
      case 'length': {
        const at = lengthLabelAt(p, mark.edge);
        if (!(at && mark.text)) return [];
        return [
          { id: mark.id, label: { at, text: mark.text }, type: 'length' },
        ];
      }
      default:
        return [];
    }
  });
  return { circle, edges, hidden, marks: drawn, names };
}

/** Room a card leaves round its solid for names and lengths: the mock's 36 px,
 * less on a small card. */
export const cardPad = (w: number, h: number) =>
  Math.min(36, 0.18 * Math.min(w, h));

/** A solid drawn to fill a card of `w` by `h`. */
export const cardFigure = (
  form: SolidForm,
  turn: Turn,
  look: HiddenEdges,
  marks: readonly SolidMark[],
  w: number,
  h: number
) =>
  figureOf(
    project(form, turn, { h, w, x: 0, y: 0 }, 'box', cardPad(w, h)),
    look,
    marks
  );

/** An edge's length in its solid's units. */
export function edgeLength(p: Projection, [a, b]: [number, number]) {
  const { vertices } = p.mesh;
  return length3(sub(vertices[a], vertices[b]));
}
