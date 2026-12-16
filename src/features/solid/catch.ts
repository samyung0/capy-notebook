import type { Figure, Projection } from './figure';
import { turned } from './figure';
import type { FaceRef, PlacedMark, PointRef } from './form';
import {
  centreOf,
  dot,
  EPS,
  type Flat,
  onFlat,
  placeOn,
  planeOf,
  pointOf,
  samePlace,
  sub,
  surfacesAt,
  type Vec,
  type Vec3,
} from './mesh';

/* What the solid editor's pointer catches (Epo 2026-12-06, S1, with board 11's
 * catching): a point first (a corner, a placed point, an edge's middle, a face's
 * centre, the foot of a line dropped square onto a face, the place straight up a
 * round side), then an edge or a rim, then a face, each with the tag that names
 * what a click gets. Faces facing away still give their centres; a free place on
 * a face is on the face nearest the viewer. */

/** How near a point a press catches it, and how near a line or rim. */
const SNAP = 16;
export const NEAR = 8;

export type Tag =
  | { of: string; type: 'midpoint' | 'on' }
  | { of: string | null; type: 'centre' | 'perpendicular' }
  | { type: 'face' | 'rim' | 'up' };

export type Caught = {
  at: Vec;
  /** Whether it is a point already named: a corner or a placed point. */
  named: boolean;
  /** What name a point placed there gets. */
  of: 'apex' | 'centre' | 'midpoint' | 'point';
  p: Vec3;
  ref: PointRef;
  tag: Tag | null;
};

/** A flat face's ref. */
export const faceRef = (p: Projection, flat: Flat): FaceRef => {
  const index = p.solid.flats.indexOf(flat);
  return {
    face: p.solid.parts[flat.part].flats.indexOf(index),
    part: flat.part,
  };
};

/** Each corner's shown name, by its vertex. */
function namesOf(p: Projection, figure: Figure) {
  const byRef = new Map<string, string>();
  for (const { corner, text } of figure.names)
    if (corner) byRef.set(`${corner.part}-${corner.corner}`, text);
  const out = new Map<number, string>();
  for (const { ref, vertex } of p.solid.corners) {
    const text = byRef.get(`${ref.part}-${ref.corner}`);
    if (text) out.set(vertex, text);
  }
  return out;
}

/** A face's name from its corners' (ABCD), or null for a disc or a corner
 * without one. */
export function faceName(p: Projection, figure: Figure, flat: Flat) {
  if (flat.radius !== null) return null;
  const names = namesOf(p, figure);
  const letters = flat.corners.map((id) => names.get(id));
  return letters.every(Boolean) ? letters.join('') : null;
}

const distance = (a: Vec, b: Vec) => Math.hypot(a[0] - b[0], a[1] - b[1]);
/** A pixel's distance from a line, and the share along it nearest. */
export function offLine(at: Vec, [a, b]: [Vec, Vec]) {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const t = Math.max(
    0,
    Math.min(
      1,
      ((at[0] - a[0]) * dx + (at[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)
    )
  );
  return { off: Math.hypot(at[0] - a[0] - t * dx, at[1] - a[1] - t * dy), t };
}
/** Whether a pixel is inside a polygon on the screen. */
export function insidePolygon([x, y]: Vec, polygon: Vec[]) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
      inside = !inside;
  }
  return inside;
}

/** Steps round a rim when finding the place on it nearest the pointer. */
const RIM_STEPS = 180;

/** The point a press at `at` catches: `from` is the line's first point when
 * one is being drawn (for a foot dropped square and the place straight up a
 * side); `points` catches the points already there alone (corners, placed
 * points, an apex), so an Angle's first click can still take an edge or a face
 * at its middle. */
export function catchAt(
  p: Projection,
  figure: Figure,
  marks: readonly PlacedMark[],
  at: Vec,
  { from = null, points = false }: { from?: Vec3 | null; points?: boolean } = {}
): Caught | null {
  const { solid } = p;
  const names = namesOf(p, figure);
  const placed: Caught[] = [];
  const point = (
    ref: PointRef,
    of: Caught['of'],
    tag: Tag | null,
    named = false
  ) => {
    const spot = pointOf(solid, ref);
    if (spot)
      placed.push({ at: p.onScreen(spot), named, of, p: spot, ref, tag });
  };

  for (const { ref, vertex } of solid.corners)
    if (names.has(vertex)) point(ref, 'point', null, true);
  // A cone's apex, which has no name.
  for (const [index, shape] of solid.parts.entries())
    if (shape.kind === 'cone') point({ corner: 0, part: index }, 'apex', null);
  for (const mark of marks)
    if (mark.type === 'point') point(mark.at, 'point', null, true);
  if (from) {
    for (const flat of solid.flats) {
      if (solid.faces[flat.face].internal) continue;
      const { normal, point: on } = planeOf(solid, flat);
      const off = dot(sub(from, on), normal);
      if (Math.abs(off) < EPS) continue;
      const foot = sub(from, [
        normal[0] * off,
        normal[1] * off,
        normal[2] * off,
      ]);
      const place = placeOn(solid, flat, foot);
      if (place)
        point({ ...faceRef(p, flat), ...place }, 'point', {
          of: faceName(p, figure, flat),
          type: 'perpendicular',
        });
    }
    // Straight up a round side, from a point on one rim to the other.
    for (const { angle, part } of surfacesAt(solid, from).sides) {
      const shape = solid.parts[part];
      if (angle === null || !shape.side || shape.kind === 'cone') continue;
      const [bottom, top] = shape.flats.map((index) => solid.flats[index]);
      const level = from[1];
      const other =
        Math.abs(level - shape.side.y0) < EPS
          ? top
          : Math.abs(level - shape.side.y1) < EPS
            ? bottom
            : null;
      if (other)
        point(
          { ...faceRef(p, other), u: Math.cos(angle), v: Math.sin(angle) },
          'point',
          { type: 'up' }
        );
    }
  }
  for (const [, { edge, part }] of points ? [] : solid.markable) {
    const [a, b] = edge.map((corner) => solid.parts[part].corners[corner]);
    const [x, y] = [names.get(a), names.get(b)];
    point(
      { edge, part, t: 0.5 },
      'midpoint',
      x && y ? { of: x + y, type: 'midpoint' } : null
    );
  }
  for (const flat of points ? [] : solid.flats) {
    const centre = solid.vertices[flat.centre];
    if (
      placed.some(
        (one) => one.tag?.type === 'centre' && samePlace(one.p, centre)
      )
    )
      continue;
    point({ ...faceRef(p, flat), ...centreOf(flat) }, 'centre', {
      of: faceName(p, figure, flat),
      type: 'centre',
    });
  }

  // A point within reach, the nearest; a tie goes to the one listed first.
  let best: Caught | null = null;
  let nearest = SNAP;
  for (const one of placed) {
    const off = distance(one.at, at);
    if (off < nearest - 0.5) {
      best = one;
      nearest = off;
    }
  }
  if (best || points) return best;

  const line = catchEdge(p, at, names);
  if (line) return line;

  const front = frontFace(p, at);
  if (!front) return null;
  const { flat, spot, place } = front;
  const name = faceName(p, figure, flat);
  return {
    at,
    named: false,
    of: 'point',
    p: spot,
    ref: { ...faceRef(p, flat), ...place },
    tag: name ? { of: name, type: 'on' } : { type: 'face' },
  };
}

/** Attach text at an exact edge fraction, even near an existing point. */
export function catchEdge(p: Projection, at: Vec, names?: Map<number, string>) {
  const { solid } = p;
  let line: Caught | null = null;
  let close = NEAR;
  for (const [, { edge, part }] of solid.markable) {
    const [a, b] = edge.map((corner) => solid.parts[part].corners[corner]);
    const { off, t } = offLine(at, [p.points[a], p.points[b]]);
    if (off > close) continue;
    const ref: PointRef = { edge, part, t };
    const spot = pointOf(solid, ref);
    const [x, y] = [names?.get(a), names?.get(b)];
    if (!spot) continue;
    close = off;
    line = {
      at: p.onScreen(spot),
      named: false,
      of: 'point',
      p: spot,
      ref,
      tag: x && y ? { of: x + y, type: 'on' } : null,
    };
  }
  const rims = new Set<number>();
  for (const flat of solid.flats) {
    if (flat.radius === null || rims.has(flat.corners[0])) continue;
    rims.add(flat.corners[0]);
    for (let step = 0; step < RIM_STEPS; step++) {
      const angle = (step / RIM_STEPS) * Math.PI * 2;
      const [u, v] = [Math.cos(angle), Math.sin(angle)];
      const spot = onFlat(solid, flat, u, v);
      if (!spot) continue;
      const screen = p.onScreen(spot);
      const off = distance(screen, at);
      if (off > close) continue;
      close = off;
      line = {
        at: screen,
        named: false,
        of: 'point',
        p: spot,
        ref: { ...faceRef(p, flat), u, v },
        tag: { type: 'rim' },
      };
    }
  }
  return line;
}

/** The visible face beneath the pointer, ignoring catches on its edges. */
export function frontFace(p: Projection, at: Vec) {
  const { solid } = p;
  let face: { flat: Flat; spot: Vec3; place: { u: number; v: number } } | null =
    null;
  let depth = Number.NEGATIVE_INFINITY;
  for (const flat of solid.flats) {
    if (!p.shown[flat.face] && p.form[0].kind !== 'surface') continue;
    const { normal, point: on } = planeOf(solid, flat);
    const spot = p.toPlane(at, on, normal);
    const place = spot && placeOn(solid, flat, spot);
    if (!(spot && place)) continue;
    const z = turned(spot, p.turn)[2];
    if (z <= depth) continue;
    depth = z;
    face = { flat, place, spot };
  }
  return face;
}

/** The line under a pixel the Angle tool takes: a segment, else an edge. */
export function lineAt(
  p: Projection,
  figure: Figure,
  marks: readonly PlacedMark[],
  at: Vec
): { line: [PointRef, PointRef]; screen: [Vec, Vec] } | null {
  for (const mark of figure.marks) {
    if (mark.type !== 'segment') continue;
    const segment = marks.find(({ id }) => id === mark.id);
    const drawn = mark.lines?.[0]?.line;
    if (segment?.type === 'segment' && drawn && offLine(at, drawn).off <= NEAR)
      return { line: [segment.from, segment.to], screen: drawn };
  }
  const { solid } = p;
  for (const [, { edge, part }] of solid.markable) {
    const [a, b] = edge.map((corner) => solid.parts[part].corners[corner]);
    const screen: [Vec, Vec] = [p.points[a], p.points[b]];
    if (offLine(at, screen).off <= NEAR)
      return {
        line: [
          { corner: edge[0], part },
          { corner: edge[1], part },
        ],
        screen,
      };
  }
  return null;
}

/** The face under a pixel among those `takes` allows (faces facing away too):
 * of those whose outline holds it, the one whose centre is nearest, so a face
 * behind is picked near its middle. */
export function faceAt(
  p: Projection,
  at: Vec,
  takes: (flat: Flat) => boolean = () => true
) {
  const { solid } = p;
  let best: Flat | null = null;
  let nearest = Number.POSITIVE_INFINITY;
  for (const flat of solid.flats) {
    if (solid.faces[flat.face].internal || !takes(flat)) continue;
    if (
      !insidePolygon(
        at,
        flat.corners.map((id) => p.points[id])
      )
    )
      continue;
    const off = distance(p.points[flat.centre], at);
    if (off < nearest) {
      best = flat;
      nearest = off;
    }
  }
  return best;
}

/** Whether two stored points are the same place on the solid. */
export const samePoint = (p: Projection, a: PointRef, b: PointRef) => {
  const [x, y] = [pointOf(p.solid, a), pointOf(p.solid, b)];
  return !!(x && y && samePlace(x, y));
};
