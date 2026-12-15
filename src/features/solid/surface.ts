import { BOARD_CATALOG } from '@/api/board.generated';
import {
  cross,
  dot,
  EPS,
  edgeKey,
  length3,
  mean,
  mul,
  type Solid,
  samePlace,
  sub,
  unit,
  type Vec3,
} from './mesh';

export type NetSource = {
  labels?: string[];
  showLabels?: boolean;
  vertices: Vec3[];
  faces: number[][];
  parents: number[];
  open: number;
};
export type Surface = {
  net?: NetSource;
  /** Dotted portions of edges outside the cut. They never make faces or snap points. */
  discarded?: [Vec3, Vec3][];
  kind: 'surface';
  vertices: Vec3[];
  faces: number[][];
};

const {
  SOLID_VERTICES_MAX,
  SOLID_FACES_MAX,
  SOLID_FACE_CORNERS_MAX,
  SOLID_SIZE_MAX,
  SOLID_EDGES_MAX,
} = BOARD_CATALOG.limits;
const vertex = (p: unknown): p is Vec3 =>
  Array.isArray(p) &&
  p.length === 3 &&
  p.every((n) => typeof n === 'number' && Math.abs(n) <= SOLID_SIZE_MAX);

export const validDiscarded = (lines: unknown) =>
  Array.isArray(lines) &&
  lines.length > 0 &&
  lines.length <= SOLID_EDGES_MAX &&
  lines.every(
    (line) =>
      Array.isArray(line) &&
      line.length === 2 &&
      line.every(vertex) &&
      !samePlace(line[0], line[1])
  );

// Every other vertex must be strictly inside each directed side. This rejects
// bow ties, star order, repeated corners and flat turns as well as concavity.
export function planarConvex(ps: Vec3[]) {
  const n = cross(sub(ps[1], ps[0]), sub(ps[2], ps[0]));
  if (length3(n) < EPS) return false;
  const normal = unit(n);
  return ps.every((a, i) => {
    if (Math.abs(dot(normal, sub(a, ps[0]))) > EPS) return false;
    const j = (i + 1) % ps.length;
    const side = cross(normal, sub(ps[j], a));
    return ps.every((b, k) => i === k || j === k || dot(side, sub(b, a)) > EPS);
  });
}

export function validSurface(vertices: unknown, faces: unknown) {
  if (
    !Array.isArray(vertices) ||
    vertices.length < 3 ||
    vertices.length > SOLID_VERTICES_MAX ||
    !vertices.every(vertex) ||
    !Array.isArray(faces) ||
    !faces.length ||
    faces.length > SOLID_FACES_MAX
  )
    return false;
  if (
    vertices.some((p, i) => vertices.slice(0, i).some((q) => samePlace(p, q)))
  )
    return false;
  const used = new Set<number>();
  const edges = new Map<string, number>();
  const seen = new Set<string>();
  for (const face of faces) {
    if (
      !Array.isArray(face) ||
      face.length < 3 ||
      face.length > SOLID_FACE_CORNERS_MAX ||
      !face.every((i) => Number.isInteger(i) && i >= 0 && i < vertices.length)
    )
      return false;
    const key = [...face].sort().join(',');
    if (seen.has(key) || !planarConvex(face.map((i) => vertices[i])))
      return false;
    seen.add(key);
    for (const [i, a] of face.entries()) {
      used.add(a);
      const edge = edgeKey(a, face[(i + 1) % face.length]);
      const count = (edges.get(edge) ?? 0) + 1;
      if (count > 2) return false;
      edges.set(edge, count);
    }
  }
  return used.size === vertices.length && edges.size <= SOLID_EDGES_MAX;
}

// Extrude each face away from the viewer. A line is behind the face only
// inside every side of this prism and strictly behind its front plane.
// Two-sided faces let the same operation handle a folded sheet and a solid.
type Plane = { normal: Vec3; origin: Vec3 };
export function occluders(solid: Solid, eye: Vec3) {
  return solid.faces.flatMap(({ corners, normal }) => {
    const view = dot(normal, eye);
    if (Math.abs(view) < EPS) return [];
    const ps = corners.map((i) => solid.vertices[i]);
    const mid = mean(ps);
    const inward = (n: Vec3, positive: boolean): Vec3 =>
      positive ? n : mul(n, -1);
    return [
      [
        { normal: inward(normal, view < 0), origin: ps[0] },
        ...ps.map((origin, i) => {
          const n = unit(cross(eye, sub(ps[(i + 1) % ps.length], origin)));
          return { normal: inward(n, dot(n, sub(mid, origin)) > 0), origin };
        }),
      ],
    ];
  });
}
function covered(planes: Plane[], a: Vec3, b: Vec3): [number, number] | null {
  let lo = 0,
    hi = 1;
  for (const [i, { origin, normal }] of planes.entries()) {
    const margin = i === 0 ? EPS : -EPS;
    const start = dot(normal, sub(a, origin)) - margin;
    const end = dot(normal, sub(b, origin)) - margin;
    if (start < 0 && end < 0) return null;
    if (start < 0) lo = Math.max(lo, start / (start - end));
    if (end < 0) hi = Math.min(hi, start / (start - end));
    if (hi - lo <= EPS) return null;
  }
  return [lo, hi];
}

export function splitVisibility(faces: Plane[][], a: Vec3, b: Vec3) {
  const ranges = faces
    .flatMap((face) => {
      const hit = covered(face, a, b);
      return hit ? [hit] : [];
    })
    .sort(([x], [y]) => x - y);
  const spans: { start: number; end: number; hidden: boolean }[] = [];
  let end = 0;
  for (const [lo, hi] of ranges) {
    if (hi <= end) continue;
    if (lo > end + EPS) spans.push({ end: lo, hidden: false, start: end });
    const last = spans.at(-1);
    if (last?.hidden) last.end = hi;
    else spans.push({ end: hi, hidden: true, start: lo });
    end = hi;
  }
  if (end < 1 - EPS) spans.push({ end: 1, hidden: false, start: end });
  return spans;
}

/**
 * A cut's dotted lines on a reshaped surface. An end on a corner stays while
 * a corner is still there. With `follow` (a move, a deform, Edit as text
 * keeping the corner count) an end whose corner moved follows it; otherwise
 * a line whose corner is gone goes with it. Ends on the removed part never
 * move. A new cut's own lines on `after` come first.
 */
export function carryDiscarded<S extends Surface>(
  before: Surface,
  after: S,
  follow = after.vertices.length === before.vertices.length
): S & Pick<Surface, 'discarded'> {
  const { discarded, ...rest } = after;
  const lines: [Vec3, Vec3][] = [...(discarded ?? [])];
  for (const line of before.discarded ?? []) {
    const ends = line.map((end) => {
      const i = before.vertices.findIndex((v) => samePlace(v, end));
      if (i < 0) return end;
      const kept = after.vertices.find((v) => samePlace(v, end));
      return kept ?? (follow ? after.vertices[i] : null);
    });
    const [a, b] = ends;
    if (a && b && !samePlace(a, b)) lines.push([a, b]);
  }
  return (
    lines.length
      ? { ...rest, discarded: lines.slice(0, SOLID_EDGES_MAX) }
      : rest
  ) as S & Pick<Surface, 'discarded'>;
}
