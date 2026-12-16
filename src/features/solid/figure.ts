import { BOARD_CATALOG } from '@/api/board.generated';
import type { AngleStyle } from '@/features/graph/angleStyle';
import {
  type CornerRef,
  type Dimension,
  type MarkType,
  type PlacedMark,
  type PointRef,
  placedMarks,
  refsOf,
  type SectionMeasure,
  type SolidForm,
  type SolidMark,
} from './form';
import { measurementText } from './measurementText';
import {
  add,
  centreOf,
  cross,
  dot,
  EPS,
  edgeKey,
  type Flat,
  flatOf,
  length3,
  mul,
  placeOn,
  planeOf,
  pointOf,
  runsInside,
  type Solid,
  samePlace,
  sharedSurface,
  sideNormal,
  solidOf,
  sub,
  unit,
  type Vec,
  type Vec3,
  withSegments,
} from './mesh';
import { roundSection } from './roundSection';
import { polygonMeasures, type Reading, roundMeasures } from './sectionMeasure';
import { occluders, planarConvex, splitVisibility } from './surface';

/* A solid card's drawing (Epo 2026-12-05, B1/R1/P1; 2026-12-06, S1/C1/H1): its
 * parts at the stored turn, in parallel projection. Faces face the viewer by
 * their outward normals; a sharp edge is hidden only when every face beside it
 * (inside ones left out) faces away, a smooth one (a round side's) is drawn only
 * where it is the outline, so the hidden edges are worked out for the whole. One
 * drawing for the board's card, its editor, Look around, the stamp that follows
 * the pointer and the saved board's preview, so none of them disagree. No
 * BlockSuite here. */

export type { Vec, Vec3 } from './mesh';
export type Box = { h: number; w: number; x: number; y: number };

/** The turn: about the upright axis, then towards or away from the viewer, in
 * degrees. Pitch stops short of straight down, where yaw would mean nothing. */
export type Turn = {
  pitch: number;
  yaw: number;
  depthScale?: number;
  depthAngle?: number;
};
export const PITCH_MAX = 89.9;
export const DEFAULT_TURN: Turn = { pitch: 24, yaw: -34 };
export const VIEWS = {
  front: { pitch: 0, yaw: 0 },
  iso: { pitch: (Math.atan(1 / Math.SQRT2) * 180) / Math.PI, yaw: -45 },
  oblique: { depthAngle: 45, depthScale: 0.5, pitch: 0, yaw: 0 },
  side: { pitch: 0, yaw: -90 },
  top: { pitch: PITCH_MAX, yaw: 0 },
} satisfies Record<string, Turn>;
/** A drag's turn: half a degree a pixel. */
export const TURN_PER_PIXEL = 0.5;

/** A turn kept in range: yaw within a turn either way, pitch short of the poles. */
export const settledTurn = ({
  pitch,
  yaw,
  depthAngle,
  depthScale,
}: Turn): Turn => ({
  ...(depthScale
    ? {
        depthAngle: Math.min(180, Math.max(-180, depthAngle ?? 45)),
        depthScale: Math.min(1, Math.max(0, depthScale)),
      }
    : {}),
  pitch: Math.max(-PITCH_MAX, Math.min(PITCH_MAX, pitch)),
  yaw: ((((yaw + 180) % 360) + 360) % 360) - 180,
});

/** How edges behind the solid show: dashed (the textbook's way), not at all, or
 * as the others (the board catalog's `hiddenEdges`). */
export const HIDDEN_EDGES = BOARD_CATALOG.enums.hiddenEdges;
export type HiddenEdges = (typeof HIDDEN_EDGES)[number];

const D = Math.PI / 180;

// The front stays true. Receding depth travels along this screen vector.
// Z is distance along the unit viewing ray, also used to test face normals.
function recession({ depthScale = 0, depthAngle = 45 }: Turn): Vec {
  return [
    depthScale * Math.cos(depthAngle * D),
    depthScale * Math.sin(depthAngle * D),
  ];
}

/** A point of the solid as the viewer sees it: x right, y up, z towards them. */
export function turned(p: Vec3, turn: Turn): Vec3 {
  const { pitch, yaw } = turn;
  const cy = Math.cos(yaw * D);
  const sy = Math.sin(yaw * D);
  const x = p[0] * cy + p[2] * sy;
  const z = -p[0] * sy + p[2] * cy;
  const y = p[1];
  const cp = Math.cos(pitch * D);
  const sp = Math.sin(pitch * D);
  const up = y * cp - z * sp,
    front = y * sp + z * cp;
  if (!turn.depthScale) return [x, up, front];
  const [a, b] = recession(turn);
  return [
    x - a * front,
    up - b * front,
    (a * x + b * up + front) / Math.hypot(1, turn.depthScale),
  ];
}

/** `turned` undone. */
export function unturned(q: Vec3, turn: Turn): Vec3 {
  let p = q;
  const { pitch, yaw } = turn;
  const cp = Math.cos(pitch * D);
  const sp = Math.sin(pitch * D);
  if (turn.depthScale) {
    const [a, b] = recession(turn);
    const z =
      (p[2] * Math.hypot(1, turn.depthScale) - a * p[0] - b * p[1]) /
      (1 + turn.depthScale ** 2);
    p = [p[0] + a * z, p[1] + b * z, z];
  }
  const y = p[1] * cp + p[2] * sp;
  const z = -p[1] * sp + p[2] * cp;
  const cy = Math.cos(yaw * D);
  const sy = Math.sin(yaw * D);
  return [p[0] * cy - z * sy, y, p[0] * sy + z * cy];
}

/** Steps round a sphere's equator and over a dome's outline. */
const EQUATOR = 72;
const OUTLINE = 48;

/** A ball's outline as the viewer sees it, or (`half`) the half of it over its
 * middle's level: a hemisphere's dome. */
function outline(c: Vec3, r: number, turn: Turn, half: boolean) {
  const right = unturned([1, 0, 0], turn);
  const across = turn.depthScale ? unit(right) : right;
  const up = turn.depthScale
    ? cross(unturned([0, 0, 1], turn), across)
    : unturned([0, 1, 0], turn);
  const middle = Math.atan2(up[1], across[1]);
  const steps = half ? OUTLINE : EQUATOR;
  const from = half ? middle - Math.PI / 2 : 0;
  const span = half ? Math.PI : Math.PI * 2;
  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = from + (span * i) / steps;
    return add(c, add(mul(across, r * Math.cos(t)), mul(up, r * Math.sin(t))));
  });
}

// ---------------------------------------------------------------- the view

/** The solid fitted in a frame: by its outline as turned (`box`, a card's, so it
 * fills its card), or by the ball round it (`ball`, the editor's, so it keeps its
 * size as it turns). */
export type Fit = 'ball' | 'box';

/** The solid on the screen: each vertex, which faces face the viewer, and its
 * middle. */
export type Projection = {
  frame: Box;
  /** The box free text is laid on, where it is not the frame: the card's, as
   * the editor shows the same solid in a larger room. */
  textFrame?: Box;
  centre: Vec;
  form: SolidForm;
  /** A point of the solid, unturned, on the screen. */
  onScreen: (p: Vec3) => Vec;
  points: Vec[];
  /** Screen pixels per unit of size. */
  scale: number;
  /** Whether each mesh face faces the viewer (a face inside never does). */
  shown: boolean[];
  solid: Solid;
  /** A screen point back onto a plane; null when it is edge on. */
  toPlane: (at: Vec, point: Vec3, normal: Vec3) => Vec3 | null;
  turn: Turn;
};

export function project(
  form: SolidForm,
  turn: Turn,
  frame: Box,
  fit: Fit,
  /** Room left round it, for names and lengths. */
  pad: number,
  // Hold one stationary vertex and the scale during a reshape. Refitting
  // the bounding ball on every move would pull the point off the pointer.
  hold?: { vertex: number; at: Vec; scale: number }
): Projection {
  const solid = solidOf(form);
  const { faces, parts, vertices } = solid;
  const seen = vertices.map((p) => turned(p, turn));
  const roomW = frame.w - 2 * pad;
  const roomH = frame.h - 2 * pad;
  let scale: number;
  let middle: Vec = [0, 0];
  if (hold) {
    scale = hold.scale;
    middle = [seen[hold.vertex][0], seen[hold.vertex][1]];
  } else if (fit === 'box') {
    const reach = [...seen];
    for (const { ball, dome } of parts) {
      if (ball) {
        const [x, y] = seen[ball.centre];
        const [a, b] = recession(turn);
        const rx = ball.r * Math.hypot(1, a),
          ry = ball.r * Math.hypot(1, b);
        reach.push([x - rx, y - ry, 0], [x + rx, y + ry, 0]);
      }
      if (dome)
        for (const p of outline(vertices[dome.centre], dome.r, turn, true))
          reach.push(turned(p, turn));
    }
    const xs = reach.map((p) => p[0]);
    const ys = reach.map((p) => p[1]);
    const [x0, x1, y0, y1] = [
      Math.min(...xs),
      Math.max(...xs),
      Math.min(...ys),
      Math.max(...ys),
    ];
    scale = Math.min(roomW / (x1 - x0 || 1), roomH / (y1 - y0 || 1));
    middle = [(x0 + x1) / 2, (y0 + y1) / 2];
  } else {
    // Round its middle, which it is centred on, so it keeps its size turning.
    let radius = Math.max(...vertices.map(length3));
    for (const { ball, dome } of parts)
      for (const round of [ball, dome])
        if (round)
          radius = Math.max(radius, length3(vertices[round.centre]) + round.r);
    scale =
      Math.min(roomW, roomH) /
      (2 * radius * Math.hypot(1, turn.depthScale ?? 0));
  }
  scale = Math.max(scale, 0);
  const cx = hold?.at[0] ?? frame.x + frame.w / 2;
  const cy = hold?.at[1] ?? frame.y + frame.h / 2;
  const toScreen = ([x, y]: Vec3): Vec => [
    cx + scale * (x - middle[0]),
    cy - scale * (y - middle[1]),
  ];
  const shown = faces.map(
    (face) => !face.internal && turned(face.normal, turn)[2] > 1e-9
  );
  return {
    centre: toScreen([0, 0, 0]),
    form,
    frame,
    onScreen: (p) => toScreen(turned(p, turn)),
    points: seen.map(toScreen),
    scale,
    shown,
    solid,
    toPlane: (at, point, normal) => {
      if (!scale) return null;
      const x = (at[0] - cx) / scale + middle[0];
      const y = -(at[1] - cy) / scale + middle[1];
      const n = turn.depthScale
        ? [
            dot(normal, unturned([1, 0, 0], turn)),
            dot(normal, unturned([0, 1, 0], turn)),
            dot(normal, unturned([0, 0, 1], turn)),
          ]
        : turned(normal, turn);
      if (Math.abs(n[2]) < 1e-6) return null;
      const c = turned(point, turn);
      const z = c[2] - (n[0] * (x - c[0]) + n[1] * (y - c[1])) / n[2];
      return unturned([x, y, z], turn);
    },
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

/** Whether a flat face faces the viewer. */
export const facing = (p: Projection, flat: Flat) => p.shown[flat.face];

/** How a line on the solid draws: lying in a face it dashes while every such face
 * faces away (as do hidden edges), and so up a round side. Through the inside, or
 * in a face two parts share where both cover it, the faces in front hide it, so
 * it dashes with hidden edges dashed (Epo 2026-12-07: a pyramid's height, as exam
 * figures draw it) and is drawn whole with them shown or hidden; out through the
 * air beside a stacked part it is drawn whole. */
function lineLook(
  p: Projection,
  look: HiddenEdges,
  a: Vec3,
  b: Vec3
): 'dashed' | 'none' | 'solid' {
  const inside = () =>
    look === 'dashed' && runsInside(p.solid, a, b) ? 'dashed' : 'solid';
  const shared = sharedSurface(p.solid, a, b);
  if (!shared) return inside();
  const { faces, flats, parts } = p.solid;
  let away: boolean;
  if (shared.side) {
    const side = parts[shared.side.part].side;
    away =
      !!side && turned(sideNormal(side, shared.side.angle), p.turn)[2] <= 1e-9;
  } else {
    const outer = shared.flats
      .map((index) => flats[index].face)
      .filter((face) => !faces[face].internal);
    if (!outer.length) return inside();
    away = !outer.some((face) => p.shown[face]);
  }
  if (!away || look === 'shown') return 'solid';
  return look === 'hidden' ? 'none' : 'dashed';
}

/** A round part's outline lines up its side as the viewer sees it: the strips
 * beside them face opposite ways. Each with its side of the screen and length. */
export function sideOutlines(p: Projection, part: number) {
  const { edges, parts, vertices } = p.solid;
  const shape = parts[part];
  if (!shape?.side) return [];
  const lines = shape.generators.flatMap(([a, b]) => {
    const edge = edges.get(edgeKey(a, b));
    if (
      !(
        edge?.faces.length === 2 &&
        p.shown[edge.faces[0]] !== p.shown[edge.faces[1]]
      )
    )
      return [];
    return [
      {
        length: length3(sub(vertices[b], vertices[a])),
        line: [p.points[a], p.points[b]] as [Vec, Vec],
      },
    ];
  });
  if (lines.length < 2) return [];
  const across = (line: [Vec, Vec]) => line[0][0] + line[1][0];
  const sorted = [...lines].sort((x, y) => across(x.line) - across(y.line));
  const [left] = sorted;
  const [right] = sorted.slice(-1);
  const axis = p.onScreen([0, (shape.side.y0 + shape.side.y1) / 2, 0]);
  return [
    { ...left, axis, side: 'left' as const },
    { ...right, axis, side: 'right' as const },
  ];
}

/** A label's place: `by` pixels out from `from` (the solid's middle on the
 * screen); straight down and right from a point on it. */
function away(from: Vec, [x, y]: Vec, by: number): Vec {
  const dx = x - from[0];
  const dy = y - from[1];
  const m = Math.hypot(dx, dy);
  if (m < 1) return [x + by * 0.7, y + by * 0.7];
  return [x + (dx / m) * by, y + (dy / m) * by];
}
/** `by` pixels off a line's middle, on the side away from `from`. */
function besideLine([a, b]: [Vec, Vec], from: Vec, by: number): Vec {
  const middle: Vec = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (length < 1) return away(from, middle, by);
  let normal: Vec = [-(b[1] - a[1]) / length, (b[0] - a[0]) / length];
  if (normal[0] * (middle[0] - from[0]) + normal[1] * (middle[1] - from[1]) < 0)
    normal = [-normal[0], -normal[1]];
  return [middle[0] + normal[0] * by, middle[1] + normal[1] * by];
}
const NAME_OUT = 15;
const LENGTH_OUT = 30;
const SEGMENT_OUT = 14;
const SIDE_OUT = 24;
/** A right angle's square, in pixels a side. */
const SQUARE = 9;
/** An angle's arc, as a share of its shorter arm, and its label's distance. */
const ARC_SHARE = 0.125;
const ANGLE_LABEL_OUT = 1.9;
const ARC_STEPS = 16;

/** An angle at `v` between the arms to `a` and `b`: its arc and its label's
 * place, or null for no angle. */
function angleArc(p: Projection, style: AngleStyle, v: Vec3, a: Vec3, b: Vec3) {
  const armA = sub(a, v);
  const armB = sub(b, v);
  if (length3(armA) < EPS || length3(armB) < EPS) return null;
  const u = unit(armA);
  const w = unit(armB);
  if (length3(add(u, w)) < 1e-6) return null;
  const rho =
    (style.arcScale ?? 1) * ARC_SHARE * Math.min(length3(armA), length3(armB));
  const arc: Vec[] = [];
  for (let i = 0; i <= ARC_STEPS; i++) {
    const t = i / ARC_STEPS;
    arc.push(p.onScreen(add(v, mul(unit(add(mul(u, 1 - t), mul(w, t))), rho))));
  }
  return {
    arc,
    at: p.onScreen(
      add(
        v,
        mul(unit(add(u, w)), rho * ANGLE_LABEL_OUT * (style.labelDistance ?? 1))
      )
    ),
  };
}

/** The angle at `v` between the arms to `a` and `b`, in degrees. */
export function degreesAt(v: Vec3, a: Vec3, b: Vec3) {
  const [u, w] = [unit(sub(a, v)), unit(sub(b, v))];
  return Math.acos(Math.max(-1, Math.min(1, dot(u, w)))) / D;
}

export function perpendicularToLine(a: Vec3, b: Vec3, point: Vec3) {
  const axis = sub(b, a);
  const span = length3(axis);
  if (span < EPS) return null;
  const t = dot(sub(point, a), axis) / (span * span);
  const arm = sub(point, add(a, mul(axis, t)));
  return length3(arm) < EPS ? null : { arm, t };
}

/** Half-plane AB–C against AB–D. Keep a shared foot if there is one. Otherwise
 * intersect each triangle with the normal plane through the midpoint of AB. */
export function planeBend(a: Vec3, b: Vec3, c: Vec3, d: Vec3) {
  const u = perpendicularToLine(a, b, c);
  const v = perpendicularToLine(a, b, d);
  if (!u || !v || length3(cross(unit(u.arm), unit(v.arm))) < EPS) return null;
  const t =
    Math.abs(u.t - v.t) < EPS && u.t >= 0 && u.t <= 1 && v.t >= 0 && v.t <= 1
      ? (u.t + v.t) / 2
      : 0.5;
  const middle = add(a, mul(sub(b, a), t));
  const clip = ({ arm, t: foot }: { arm: Vec3; t: number }) => {
    const scale =
      Math.abs(foot - t) < EPS
        ? 1
        : foot > t
          ? t / foot
          : foot < t
            ? (1 - t) / (1 - foot)
            : 1;
    return mul(arm, scale);
  };
  const first = clip(u);
  const second = clip(v);
  if (length3(first) < EPS || length3(second) < EPS) return null;
  // Each arm stays on its own point's side of the line, so the angle is the
  // one between the half-planes holding C and D and may be obtuse.
  return {
    arms: [add(middle, first), add(middle, second)] as [Vec3, Vec3],
    middle,
  };
}

/** A right angle's square at `corner`, along the screen lines to `a` and `b`. */
function squareAt(corner: Vec, a: Vec, b: Vec): Vec[] | null {
  const along = (to: Vec): Vec | null => {
    const m = Math.hypot(to[0] - corner[0], to[1] - corner[1]);
    return m < 1 ? null : [(to[0] - corner[0]) / m, (to[1] - corner[1]) / m];
  };
  const [u, w] = [along(a), along(b)];
  if (!(u && w)) return null;
  return [
    [corner[0] + u[0] * SQUARE, corner[1] + u[1] * SQUARE],
    [corner[0] + (u[0] + w[0]) * SQUARE, corner[1] + (u[1] + w[1]) * SQUARE],
    [corner[0] + w[0] * SQUARE, corner[1] + w[1] * SQUARE],
  ];
}

/** The line and face an angle stands on, worked out: the end on the face's
 * plane, the other end, and that end's foot dropped onto the plane; null when
 * neither or both ends are on it, or the line stands straight up from it. */
export function lineOnFace(solid: Solid, line: [Vec3, Vec3], flat: Flat) {
  const { normal, point } = planeOf(solid, flat);
  const [d0, d1] = line.map((end) => dot(sub(end, point), normal));
  const onPlane = [Math.abs(d0) < EPS, Math.abs(d1) < EPS];
  if (onPlane[0] === onPlane[1]) return null;
  const [near, far] = onPlane[0] ? line : [line[1], line[0]];
  const foot = sub(far, mul(normal, onPlane[0] ? d1 : d0));
  if (samePlace(foot, near) || !placeOn(solid, flat, foot)) return null;
  return { far, foot, near };
}

/** Two polygon faces' shared edge, by their vertices; null for none. */
function sharedEdge(a: Flat, b: Flat): [number, number] | null {
  if (a.radius !== null || b.radius !== null || a === b) return null;
  for (const [i, x] of a.corners.entries()) {
    const y = a.corners[(i + 1) % a.corners.length];
    const j = b.corners.indexOf(x);
    if (j < 0) continue;
    const n = b.corners.length;
    if (b.corners[(j + 1) % n] === y || b.corners[(j + n - 1) % n] === y)
      return [x, y];
  }
  return null;
}

/** The angle between two faces along their shared edge: from its middle, a line
 * in each face square to the edge, as far as the face reaches that way; null
 * for no shared edge, or for two faces in one plane. */
export function facesBend(solid: Solid, a: Flat, b: Flat) {
  const edge = sharedEdge(a, b);
  const [na, nb] = [a, b].map((flat) => solid.faces[flat.face].normal);
  if (!edge || length3(cross(na, nb)) < EPS) return null;
  const [p, q] = edge.map((id) => solid.vertices[id]);
  const middle = mul(add(p, q), 0.5);
  const along = unit(sub(q, p));
  const arm = (flat: Flat) => {
    const normal = solid.faces[flat.face].normal;
    let into = unit(cross(normal, along));
    const centre = solid.vertices[flat.centre];
    if (dot(sub(centre, middle), into) < 0) into = mul(into, -1);
    // It leaves the face where it first crosses another of its sides.
    const n = flat.corners.length;
    const reach = Math.min(
      ...flat.corners.flatMap((id, k) => {
        const [x, y] = [id, flat.corners[(k + 1) % n]].map((corner) =>
          sub(solid.vertices[corner], middle)
        );
        const [sx, sy] = [dot(x, along), dot(y, along)];
        if (sx * sy > 0 || sx === sy) return [];
        const far = dot(x, into) + (sx / (sx - sy)) * dot(sub(y, x), into);
        return far > EPS ? [far] : [];
      })
    );
    return add(middle, mul(into, reach));
  };
  return { arms: [arm(a), arm(b)] as [Vec3, Vec3], middle };
}

// ---------------------------------------------------------------- the figure

export type FigureLine<Path extends Vec[] = [Vec, Vec]> = {
  line: Path;
  style: 'solid' | 'dashed' | 'dotted';
  weight: 1 | 2 | 3;
};

/** Point the same way even when the two segments were drawn in opposite directions. */
export function segmentMarks(
  [[x, y], [a, b]]: [Vec, Vec],
  parallel = 0,
  ticks = 0
): Vec[][] {
  const dx = a - x,
    dy = b - y;
  const length = Math.hypot(dx, dy);
  if (length < EPS) return [];
  const by = dx < 0 || (dx === 0 && dy < 0) ? -length : length;
  const u = dx / by,
    v = dy / by;
  const at = (along: number, across: number): Vec => [
    (x + a) / 2 + along * u - across * v,
    (y + b) / 2 + along * v + across * u,
  ];
  const paths: Vec[][] = [];
  if (length >= (12 + 6 * parallel) * (ticks ? 2 : 1)) {
    for (let i = 0; i < parallel; i++) {
      const shift = (ticks ? length * 0.15 : 0) + 6 * (i - (parallel - 1) / 2);
      paths.push([at(shift - 3, -5), at(shift + 3, 0), at(shift - 3, 5)]);
    }
  }
  if (length >= 6 + 5 * ticks) {
    for (let i = 0; i < ticks; i++) {
      const shift = 5 * (i - (ticks - 1) / 2);
      paths.push([at(shift, -5), at(shift, 5)]);
    }
  }
  return paths;
}

/** A styled segment replaces the mesh underneath it, even partway along an
 * edge or with front and back edges coincident in a straight-on view.
 * Split runs only at overlaps so dashes keep running around corners. */
function trimEdges(runs: Vec[][], cuts: [Vec, Vec][]) {
  if (!cuts.length) return runs;
  const pieces: Vec[][] = [];
  for (const run of runs) {
    let piece = [run[0]];
    for (let i = 1; i < run.length; i++) {
      const [x, y] = run[i - 1];
      const dx = run[i][0] - x,
        dy = run[i][1] - y;
      const length = Math.hypot(dx, dy);
      if (length < EPS) continue;
      const u = dx / length,
        v = dy / length;
      const gaps: [number, number][] = [];
      for (const [[a, b], [c, d]] of cuts) {
        if (
          Math.abs((a - x) * v - (b - y) * u) > EPS ||
          Math.abs((c - x) * v - (d - y) * u) > EPS
        )
          continue;
        const s = (a - x) * u + (b - y) * v,
          t = (c - x) * u + (d - y) * v;
        const start = Math.max(0, Math.min(s, t)),
          end = Math.min(length, Math.max(s, t));
        if (end - start > EPS) gaps.push([start, end]);
      }
      const at = (distance: number): Vec => [
        x + distance * u,
        y + distance * v,
      ];
      let cursor = 0;
      for (const [start, end] of gaps.sort(([a], [b]) => a - b)) {
        if (end <= cursor) continue;
        if (start > cursor + EPS) piece.push(at(start));
        if (piece.length > 1) pieces.push(piece);
        piece = [at(end)];
        cursor = end;
      }
      if (cursor < length - EPS) piece.push(run[i]);
    }
    if (piece.length > 1) pieces.push(piece);
  }
  return pieces;
}

// A manual label follows this projected point, independent of automatic placement.
type FigureLabel = { at: Vec; anchor?: Vec; text: string; size?: number };
export type FigureMark = {
  shade?: Vec[];
  /** An angle's arc. */
  arc?: Vec[];
  chevrons?: Vec[][];
  /** A placed point's dot. */
  dot?: Vec;
  id: string;
  label?: FigureLabel;
  /** Right angles' squares. */
  squares?: Vec[][];
} & (
  | { type: 'section'; lines: [FigureLine<Vec[]>, ...FigureLine[]] }
  | { type: Exclude<MarkType, 'name' | 'section'>; lines?: FigureLine[] }
);

/** What is drawn, on the screen: the edges in view (each run one line), those
 * behind, a sphere's outline, the ready-made centres the marks use, the names
 * and the marks. A name is a corner's (by its first ref, and the name mark it
 * shows) or a placed point's (by its mark). */
export type Figure = {
  circle: { at: Vec; r: number } | null;
  dots: Vec[];
  discarded: Vec[][];
  edges: Vec[][];
  hidden: Vec[][];
  marks: FigureMark[];
  names: (FigureLabel & {
    corner?: CornerRef;
    mark?: string;
    leader?: boolean;
  })[];
};

const refKey = ({ corner, part }: CornerRef) => `${part}-${corner}`;

/** Each point a mark stands on. */
function pointsOf(mark: PlacedMark): PointRef[] {
  switch (mark.type) {
    case 'point':
      return [mark.at];
    case 'segment':
      return [mark.from, mark.to];
    case 'planeAngle':
    case 'angle':
      return mark.at;
    case 'lineFace':
      return mark.line;
    default:
      return [];
  }
}

/** Whether a point is a flat face's ready-made centre. */
function isCentre(solid: Solid, ref: PointRef) {
  if (!('u' in ref)) return false;
  const flat = flatOf(solid, ref);
  if (!flat) return false;
  const { u, v } = centreOf(flat);
  return Math.abs(ref.u - u) < EPS && Math.abs(ref.v - v) < EPS;
}

// A segment misses the name box if separated on X, Y or its normal.
// Work in screen pixels, so the clearance tracks the 14 px font at any zoom.
export function clearOfEdges(
  runs: Vec[][],
  x: number,
  y: number,
  w: number,
  h = 9
) {
  for (const run of runs)
    for (let i = 1; i < run.length; i++) {
      const [ax, ay] = run[i - 1],
        [bx, by] = run[i];
      if (
        Math.min(ax, bx) > x + w ||
        Math.max(ax, bx) < x - w ||
        Math.min(ay, by) > y + h ||
        Math.max(ay, by) < y - h
      )
        continue;
      const dx = bx - ax,
        dy = by - ay;
      if (
        Math.abs((x - ax) * dy - (y - ay) * dx) <=
        w * Math.abs(dy) + h * Math.abs(dx)
      )
        return false;
    }
  return true;
}

// In a front or side view two corners can project onto one point. Try
// nearby positions in a fixed order so editing and marking agree.
function namePlace(
  names: Figure['names'],
  runs: Vec[][],
  at: Vec,
  anchor: Vec,
  text: string,
  size = 14
): Vec | null {
  const ratio = size / 14;
  const halfWidth = 2 + 5 * text.length * ratio;
  const free = ([x, y]: Vec) =>
    clearOfEdges(runs, x, y, halfWidth, 2 + size / 2) &&
    names.every(
      (other) =>
        Math.abs(y - other.at[1]) >= 2 + (size + (other.size ?? 14)) / 2 ||
        Math.abs(x - other.at[0]) >=
          halfWidth + 2 + 5 * other.text.length * ((other.size ?? 14) / 14)
    );
  if (free(at)) return at;
  for (const [dx, dy] of [
    [1, -1],
    [-1, -1],
    [1, 1],
    [-1, 1],
    [0, -1],
    [0, 1],
    [1, 0],
    [-1, 0],
  ]) {
    const next: Vec = [
      anchor[0] + dx * NAME_OUT * ratio,
      anchor[1] + dy * NAME_OUT * ratio,
    ];
    if (free(next)) return next;
  }
  return null;
}

function measurementSpan(
  p: Projection,
  kind: SectionMeasure,
  reading: Reading,
  tilted: boolean
): [Vec, Vec] | undefined {
  const { centre, normal, line, value } = reading;
  if (kind === 'radius' || kind === 'diameter') {
    // The intersection with the screen plane is seen at its true scale.
    let axis = cross(normal, unturned([0, 0, 1], p.turn));
    axis = length3(axis) < EPS ? unit(unturned([1, 0, 0], p.turn)) : unit(axis);
    if (turned(axis, p.turn)[0] < 0) axis = mul(axis, -1);
    const delta = mul(axis, kind === 'radius' ? value : value / 2);
    return [
      p.onScreen(kind === 'radius' ? centre : sub(centre, delta)),
      p.onScreen(add(centre, delta)),
    ];
  }
  // For an oblique plane the foot on a supporting plane can lie outside
  // the part. Show the distance without inventing a line through the solid.
  if (line && !tilted) return [p.onScreen(line[0]), p.onScreen(line[1])];
}

function clampLabel(frame: Box, anchor: Vec, half: number, ratio: number): Vec {
  const clamp = (value: number, origin: number, size: number, pad: number) =>
    size < 2 * pad
      ? origin + size / 2
      : Math.max(origin + pad, Math.min(origin + size - pad, value));
  return [
    clamp(anchor[0], frame.x, frame.w, half),
    clamp(anchor[1], frame.y, frame.h, 11 * ratio),
  ];
}

function manualPosition(
  frame: Box,
  anchor: Vec,
  offset: Vec,
  text: string,
  size = 13
) {
  const ratio = size / 13;
  return clampLabel(
    frame,
    [anchor[0] + offset[0], anchor[1] + offset[1]],
    2 + 4 * text.length * ratio,
    ratio
  );
}
function caption(
  frame: Box,
  anchor: Vec,
  mark: { text: string; size?: number; labelOffset?: Vec },
  base: number
) {
  const { text, size, labelOffset } = mark;
  return {
    anchor,
    at: labelOffset
      ? manualPosition(frame, anchor, labelOffset, text, size ?? base)
      : anchor,
    size,
    text,
  };
}

function measurementLabel(
  frame: Box,
  anchor: Vec,
  text: string,
  runs: Vec[][],
  names: Figure['names'],
  span: boolean,
  ratio: number
) {
  const half = 2 + 4 * text.length * ratio;
  const place = (dx: number, dy: number) =>
    clampLabel(frame, [anchor[0] + dx, anchor[1] + dy], half, ratio);
  const clear = ([x, y]: Vec) =>
    clearOfEdges(runs, x, y, half, 9 * ratio) &&
    names.every(
      (other) =>
        Math.abs(y - other.at[1]) >= 8 * (ratio + (other.size ?? 13) / 13) ||
        Math.abs(x - other.at[0]) >=
          half + 2 + 4 * other.text.length * ((other.size ?? 13) / 13)
    );
  const middle = place(0, 0);
  if (clear(middle)) return middle;
  for (let d = 15; d <= 90; d += 15) {
    const x = half + d;
    for (const [dx, dy] of [
      [0, -d],
      [0, d],
      [x, 0],
      [-x, 0],
      [x, -d],
      [-x, -d],
      [x, d],
      [-x, d],
    ]) {
      const next = place(dx, dy);
      if (clear(next)) return next;
    }
  }
  return place(0, span ? -15 : 0);
}

function measured(
  p: Projection,
  kind: SectionMeasure,
  reading: Reading,
  mark: { text?: string; size?: number; labelOffset?: Vec },
  rim: Vec[],
  runs: Vec[][],
  names: Figure['names'],
  tilted = false
) {
  const text = mark.text ?? measurementText(kind, reading.value);
  const span = measurementSpan(p, kind, reading, tilted);
  const lines: FigureLine[] = [];
  const anchor: Vec = span
    ? [(span[0][0] + span[1][0]) / 2, (span[0][1] + span[1][1]) / 2]
    : p.onScreen(reading.centre);
  if (span)
    lines.push({
      line: span,
      style: kind === 'distance' ? 'dashed' : 'solid',
      weight: 1,
    });
  return placedLabel(p, anchor, text, mark, runs, names, lines, rim, span);
}

/** Stop at the label box, leaving the letters clear. */
export function labelLeader(
  anchor: Vec,
  at: Vec,
  text: string,
  size: number,
  minDistance = 0
): FigureLine | undefined {
  const dx = at[0] - anchor[0],
    dy = at[1] - anchor[1];
  if (Math.hypot(dx, dy) <= minDistance) return;
  const ratio = size / 13;
  const f = Math.min(
    (3 + 4 * text.length * ratio) / Math.abs(dx),
    (10 * ratio) / Math.abs(dy)
  );
  if (f < 1)
    return {
      line: [anchor, [at[0] - dx * f, at[1] - dy * f]],
      style: 'solid',
      weight: 1,
    };
}

function placedLabel(
  p: Projection,
  anchor: Vec,
  text: string,
  { size, labelOffset }: { size?: number; labelOffset?: Vec },
  runs: Vec[][],
  names: Figure['names'],
  lines: FigureLine[] = [],
  rim?: Vec[],
  span?: [Vec, Vec]
) {
  const avoid = rim ? [...runs, rim] : runs;
  if (span) avoid.push(span);
  const ratio = (size ?? 13) / 13;
  const at = labelOffset
    ? manualPosition(p.frame, anchor, labelOffset, text, size)
    : measurementLabel(p.frame, anchor, text, avoid, names, !!span, ratio);
  const line = labelLeader(anchor, at, text, size ?? 13, 28);
  if (line) lines.push(line);
  const label = { anchor, at, size, text };
  names.push(label);
  return { label, lines };
}

/** The solid and the marks made on its parts as they are. */
export function figureOf(
  p: Projection,
  look: HiddenEdges,
  stored: readonly SolidMark[],
  foldedLetters?: readonly string[] | string
): Figure {
  const marks = placedMarks(p.form, stored);
  // A projection need not carry the segments: the figure resolves its own.
  const solid = withSegments(p.solid, marks);
  const { edges: meshEdges, parts, smooth, vertices } = solid;
  const edges: Vec[][] = [];
  const hidden: Vec[][] = [];
  let circle: Figure['circle'] = null;
  const dots: Vec[] = [];

  const masks =
    p.form[0].kind === 'surface' && look !== 'shown'
      ? occluders(solid, unturned([0, 0, 1], p.turn))
      : null;
  const split = (
    a: Vec3,
    b: Vec3,
    weight: FigureLine['weight']
  ): FigureLine[] => {
    const at = (t: number) => p.onScreen(add(a, mul(sub(b, a), t)));
    return splitVisibility(masks ?? [], a, b).flatMap(
      ({ start, end, hidden }) =>
        hidden && look === 'hidden'
          ? []
          : [
              {
                line: [at(start), at(end)],
                style: hidden ? 'dashed' : 'solid',
                weight,
              },
            ]
    );
  };
  /** A marked line: split by the faces in front of it on a custom solid, else
   * one stroke by the faces it lies in. */
  const strokes = (a: Vec3, b: Vec3): FigureLine[] => {
    if (masks) return split(a, b, 2);
    const style = lineLook(p, look, a, b);
    return style === 'none'
      ? []
      : [{ line: [p.onScreen(a), p.onScreen(b)], style, weight: 2 }];
  };
  const ahead: [number, number][] = [];
  const behind: [number, number][] = [];
  const net = p.form[0].kind === 'surface' ? p.form[0].net : undefined;
  for (const [key, { a, b, faces }] of meshEdges) {
    if (!faces.length) continue;
    if (net?.open === 100 && faces.length === 2) {
      hidden.push([p.points[a], p.points[b]]);
      continue;
    }
    if (masks) {
      for (const { style, line } of split(vertices[a], vertices[b], 2))
        (style === 'dashed' ? hidden : edges).push(line);
      continue;
    }
    if (smooth.has(key)) {
      if (faces.length === 2 && p.shown[faces[0]] !== p.shown[faces[1]])
        ahead.push([a, b]);
      continue;
    }
    if (faces.some((f) => p.shown[f]) || look === 'shown') ahead.push([a, b]);
    else if (look === 'dashed') behind.push([a, b]);
  }
  const lines = (pairs: [number, number][]) =>
    chain(pairs).map((run) => run.map((i) => p.points[i]));
  edges.push(...lines(ahead));
  hidden.push(...lines(behind));

  for (const { ball, dome } of parts) {
    // A dome's centre shows a dot only when a mark uses it (Epo 2026-12-07).
    if (dome)
      edges.push(
        outline(vertices[dome.centre], dome.r, p.turn, true).map(p.onScreen)
      );
    if (!ball) continue;
    const c = vertices[ball.centre];
    if (p.turn.depthScale)
      edges.push(outline(c, ball.r, p.turn, false).map(p.onScreen));
    else circle = { at: p.onScreen(c), r: ball.r * p.scale };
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
      return add(c, [ball.r * Math.cos(t), 0, ball.r * Math.sin(t)]);
    };
    for (let i = 0; i < EQUATOR; i++) {
      const [a, b] = [at(i), at(i + 1)];
      const facingNow =
        turned(sub(a, c), p.turn)[2] + turned(sub(b, c), p.turn)[2] >= 0 ||
        look === 'shown';
      if (facingNow !== front) {
        close();
        run = [p.onScreen(a)];
        front = facingNow;
      }
      run.push(p.onScreen(b));
    }
    close();
  }

  // A corner's latest name mark, of those its parts keep.
  const renamed = new Map<string, Extract<PlacedMark, { type: 'name' }>>();
  for (const mark of marks)
    if (mark.type === 'name') renamed.set(refKey(mark.at), mark);
  const runs = edges.concat(hidden);
  const names: Figure['names'] = [];
  // At 0% the editor rejoins the seams, so only its draft knows that
  // this is still a net and which original letters to use.
  const declutter = !!net || !!foldedLetters;
  const netAnchors: Vec[] = [];
  for (const { letter, ref, vertex } of solid.corners) {
    const name = renamed.get(refKey(ref));
    const text = name?.text ?? foldedLetters?.[vertex] ?? letter;
    if (!text) continue;
    const at: Vec =
      parts[ref.part].kind === 'sphere'
        ? [p.points[vertex][0] + 12, p.points[vertex][1] - 10]
        : away(p.centre, p.points[vertex], NAME_OUT);
    const anchor = p.points[vertex];
    // As a cut closes, its split corners can project to almost the same
    // point. Keep only one automatic label within a label-height radius.
    if (
      declutter &&
      !name &&
      netAnchors.some(([x, y]) => Math.hypot(anchor[0] - x, anchor[1] - y) < 16)
    )
      continue;
    const position = name?.labelOffset
      ? manualPosition(p.frame, anchor, name.labelOffset, text, name.size ?? 14)
      : namePlace(names, runs, at, anchor, text, name?.size);
    if (declutter && !name && !position) continue;
    if (declutter) netAnchors.push(anchor);
    names.push({
      anchor,
      at: position ?? at,
      corner: ref,
      leader: name?.leader,
      mark: name?.id,
      size: name?.size,
      text,
    });
  }

  // Ready-made centres the marks stand on, as dots (a placed point has its own).
  const placed = marks.flatMap((mark) =>
    mark.type === 'point' ? [pointOf(solid, mark.at)] : []
  );
  for (const mark of marks)
    for (const ref of pointsOf(mark)) {
      if (mark.type === 'point' || !isCentre(solid, ref)) continue;
      const at = pointOf(solid, ref);
      if (at && !placed.some((one) => one && samePlace(one, at))) {
        placed.push(at);
        dots.push(p.onScreen(at));
      }
    }

  const cuts: [Vec, Vec][] = [];
  const drawnSegments = new Map<string, [Vec3, Vec3]>();
  for (const mark of marks)
    if (mark.type === 'segment') {
      const from = pointOf(solid, mark.from);
      const to = pointOf(solid, mark.to);
      if (from && to && !samePlace(from, to))
        drawnSegments.set(mark.id, [from, to]);
    }

  // An angle owns its missing arms. Let existing edges and styled segments
  // keep their stroke, including when an endpoint sits partway along one.
  const angleArm = (v: Vec3, end: Vec3): FigureLine[] => {
    const covers = (a: Vec3, b: Vec3) => {
      const along = sub(b, a);
      const size = length3(along);
      const on = (q: Vec3) =>
        length3(cross(along, sub(q, a))) <= EPS * size &&
        dot(sub(q, a), sub(q, b)) <= EPS;
      return size > EPS && on(v) && on(end);
    };
    for (const [a, b] of drawnSegments.values()) if (covers(a, b)) return [];
    for (const { a, b, faces } of meshEdges.values())
      if (faces.length && covers(vertices[a], vertices[b])) return [];
    return strokes(v, end);
  };

  /** A segment's right angles: at an end where it stands square on a face it
   * does not lie in, against another segment from there lying in that face, or
   * (a height through the inside, at its last end) against the face's line best
   * seen. */
  const rightAngles = (id: string, [from, to]: [Vec3, Vec3]) => {
    const squares: Vec[][] = [];
    const inside = !sharedSurface(solid, from, to);
    for (const [end, other] of [
      [from, to],
      [to, from],
    ] as const) {
      const along = unit(sub(other, end));
      for (const flat of solid.flats) {
        if (solid.faces[flat.face].internal || !placeOn(solid, flat, end))
          continue;
        const { normal } = planeOf(solid, flat);
        if (Math.abs(dot(along, normal)) < 1 - 1e-6) continue;
        let arm: Vec3 | null = null;
        for (const [otherId, line] of drawnSegments) {
          if (otherId === id) continue;
          const [a, b] = line;
          const far = samePlace(a, end) ? b : samePlace(b, end) ? a : null;
          if (far && placeOn(solid, flat, far)) arm = far;
        }
        if (!arm && inside && end === to) arm = bestSeen(p, flat, end, other);
        const square =
          arm && squareAt(p.onScreen(end), p.onScreen(other), p.onScreen(arm));
        if (square) squares.push(square);
      }
    }
    return squares;
  };

  const occupied = names.slice();
  // A sphere's silhouette is painted separately from its wireframe.
  let measurementRuns = runs;
  if (circle && marks.some((mark) => mark.type === 'section' && mark.measure)) {
    const {
      at: [x, y],
      r,
    } = circle;
    const outline = Array.from({ length: EQUATOR + 1 }, (_, i): Vec => {
      const a = (2 * Math.PI * i) / EQUATOR;
      return [x + r * Math.cos(a), y + r * Math.sin(a)];
    });
    measurementRuns = [...runs, outline];
  }
  const drawn = marks.flatMap((mark): FigureMark[] => {
    switch (mark.type) {
      case 'text': {
        const { at, text, id, type, size } = mark;
        if ('x' in at) {
          const box = p.textFrame ?? p.frame;
          const { x, y, w, h } = box;
          const ratio = (size ?? 13) / 13;
          const label = {
            at: clampLabel(
              box,
              [x + at.x * w, y + at.y * h],
              2 + 4 * text.length * ratio,
              ratio
            ),
            size,
            text,
          };
          occupied.push(label);
          return [{ id, label, type }];
        }
        const point = pointOf(solid, at);
        return point
          ? [
              {
                id,
                type,
                ...placedLabel(
                  p,
                  p.onScreen(point),
                  text,
                  mark,
                  runs,
                  occupied
                ),
              },
            ]
          : [];
      }
      case 'section': {
        const rim = roundSection(solid, mark.at).map((q) => p.onScreen(q));
        if (rim.length < 3) return [];
        const loop = [...rim, rim[0]];
        const reading =
          mark.measure && roundMeasures(solid, mark.at)[mark.measure];
        const dim =
          mark.measure && reading
            ? measured(
                p,
                mark.measure,
                reading,
                mark,
                loop,
                measurementRuns,
                occupied,
                mark.at.tilt !== 0
              )
            : undefined;
        return [
          {
            id: mark.id,
            label: dim?.label,
            lines: [
              { line: loop, style: 'solid', weight: 3 },
              ...(dim?.lines ?? []),
            ],
            shade: mark.shaded ? rim : undefined,
            type: 'section',
          },
        ];
      }
      case 'sectionLabel': {
        const points = mark.at.map((ref) => pointOf(solid, ref));
        if (!points.every((q) => q !== null)) return [];
        const base =
          mark.base === undefined
            ? undefined
            : flatOf(solid, {
                face: mark.base,
                part: mark.at[0].part,
              })?.corners.map((i) => vertices[i]);
        const reading = polygonMeasures(points, base)[mark.measure];
        if (!reading) return [];
        const rim = [...points, points[0]].map((q) => p.onScreen(q));
        return [
          {
            id: mark.id,
            type: 'sectionLabel',
            ...measured(p, mark.measure, reading, mark, rim, runs, occupied),
          },
        ];
      }
      case 'shade': {
        const points = mark.at.map((ref) => pointOf(solid, ref));
        if (
          points.length < 3 ||
          !points.every((p) => p !== null) ||
          !planarConvex(points)
        )
          return [];
        return [
          {
            id: mark.id,
            shade: points.map((q) => p.onScreen(q)),
            type: 'shade',
          },
        ];
      }
      case 'point': {
        const at = pointOf(solid, mark.at);
        if (!at) return [];
        const screen = p.onScreen(at);
        if (mark.text) {
          const label = away(p.centre, screen, NAME_OUT);
          names.push({
            anchor: screen,
            at: mark.labelOffset
              ? manualPosition(
                  p.frame,
                  screen,
                  mark.labelOffset,
                  mark.text,
                  mark.size ?? 14
                )
              : (namePlace(names, runs, label, screen, mark.text, mark.size) ??
                label),
            leader: mark.leader,
            mark: mark.id,
            size: mark.size,
            text: mark.text,
          });
        }
        return [{ dot: screen, id: mark.id, type: 'point' }];
      }
      case 'segment': {
        const line = drawnSegments.get(mark.id);
        if (!line) return [];
        const manual =
          mark.style && mark.style !== 'auto' ? mark.style : undefined;
        const style = manual ?? (masks ? 'solid' : lineLook(p, look, ...line));
        const screen: [Vec, Vec] = [p.onScreen(line[0]), p.onScreen(line[1])];
        const weight = mark.weight ?? 2;
        const lines: FigureLine[] =
          masks && !manual
            ? split(...line, weight)
            : style === 'none'
              ? []
              : [{ line: screen, style, weight }];
        if (lines.length && (manual || weight !== 2)) cuts.push(screen);
        // A foreground face may hide the midpoint. Use the longest visible
        // span, breaking ties by the segment's stored direction.
        let span: FigureLine['line'] | undefined;
        let longest = 0;
        if (mark.parallel || mark.ticks)
          for (const { line: piece, style: ink } of lines) {
            if (masks && !manual && ink !== 'solid') continue;
            const [[x, y], [u, v]] = piece;
            const size = (x - u) ** 2 + (y - v) ** 2;
            if (size > longest + EPS) {
              longest = size;
              span = piece;
            }
          }
        return [
          {
            chevrons: span
              ? segmentMarks(span, mark.parallel, mark.ticks)
              : undefined,
            id: mark.id,
            lines,
            squares: rightAngles(mark.id, line),
            type: 'segment',
          },
        ];
      }
      case 'planeAngle':
      case 'angle': {
        const [first, second, third, fourth] = mark.at.map((ref) =>
          pointOf(solid, ref)
        );
        if (!(first && second && third)) return [];
        let a = first,
          v = second,
          b = third;
        let axis: FigureLine[] = [];
        if (mark.type === 'planeAngle') {
          const bend = fourth && planeBend(first, second, third, fourth);
          if (!bend) return [];
          v = bend.middle;
          [a, b] = bend.arms;
          axis = angleArm(first, second);
        }
        const arc = angleArc(p, mark, v, a, b);
        if (!arc) return [];
        return [
          {
            arc: arc.arc,
            id: mark.id,
            label: mark.text ? caption(p.frame, arc.at, mark, 17) : undefined,
            lines: [...axis, ...angleArm(v, a), ...angleArm(v, b)],
            type: mark.type,
          },
        ];
      }
      case 'lineFace': {
        const ends = mark.line.map((ref) => pointOf(solid, ref));
        const flat = flatOf(solid, mark.face);
        if (!(ends[0] && ends[1] && flat)) return [];
        const found = lineOnFace(solid, [ends[0], ends[1]], flat);
        if (!found) return [];
        const { far, foot, near } = found;
        const arc = angleArc(p, mark, near, far, foot);
        const drawnLines = [...strokes(near, foot), ...strokes(far, foot)];
        const square = squareAt(
          p.onScreen(foot),
          p.onScreen(near),
          p.onScreen(far)
        );
        return [
          {
            arc: arc?.arc,
            id: mark.id,
            label:
              arc && mark.text ? caption(p.frame, arc.at, mark, 17) : undefined,
            lines: drawnLines,
            squares: square ? [square] : [],
            type: 'lineFace',
          },
        ];
      }
      case 'faceAngle': {
        const [a, b] = mark.faces.map((ref) => flatOf(solid, ref));
        const bend = a && b ? facesBend(solid, a, b) : null;
        if (!(a && b && bend)) return [];
        const arc = angleArc(p, mark, bend.middle, ...bend.arms);
        const drawnLines = bend.arms.flatMap((arm) =>
          strokes(bend.middle, arm)
        );
        return [
          {
            arc: arc?.arc,
            id: mark.id,
            label:
              arc && mark.text ? caption(p.frame, arc.at, mark, 17) : undefined,
            lines: drawnLines,
            type: 'faceAngle',
          },
        ];
      }
      case 'length': {
        if (!mark.text) return [];
        const target = lengthTarget(p, mark.at, drawnSegments);
        if (!target) return [];
        const arrow =
          mark.dimension &&
          dimensionArrow(
            target.line,
            target.axis,
            mark,
            mark.dimension,
            p.frame
          );
        return [
          {
            id: mark.id,
            type: 'length',
            ...(arrow || {
              label: caption(p.frame, target.label, mark, 13),
            }),
          },
        ];
      }
      default:
        return [];
    }
  });
  return {
    circle,
    discarded: solid.discarded.map(([a, b]) => [p.points[a], p.points[b]]),
    dots,
    edges: trimEdges(edges, cuts),
    hidden: trimEdges(hidden, cuts),
    marks: drawn,
    names,
  };
}

/** The drawn span and the plain label position, before optional dimension arrows. */
function lengthTarget(
  p: Projection,
  at: Extract<PlacedMark, { type: 'length' }>['at'],
  segments: ReadonlyMap<string, [Vec3, Vec3]>
) {
  if ('side' in at) {
    const side = sideOutlines(p, at.part).find((o) => o.side === at.side);
    return (
      side && { ...side, label: besideLine(side.line, side.axis, SIDE_OUT) }
    );
  }
  const [a, b] =
    'edge' in at
      ? at.edge.map((corner) => pointOf(p.solid, { corner, part: at.part }))
      : (segments.get(at.segment) ?? []);
  if (!(a && b)) return null;
  const line: [Vec, Vec] = [p.onScreen(a), p.onScreen(b)];
  return {
    axis: p.centre,
    label:
      'edge' in at
        ? away(p.centre, p.onScreen(mul(add(a, b), 0.5)), LENGTH_OUT)
        : besideLine(line, p.centre, SEGMENT_OUT),
    line,
  };
}

const spacing = (level: Dimension) => 12 + 12 * Math.abs(level);

/** Measure along the projected span. Keep the text horizontal, allowing
 * space through the arrow for it, or beside a foreshortened line. */
function dimensionArrow(
  line: [Vec, Vec],
  axis: Vec,
  mark: Extract<PlacedMark, { type: 'length' }>,
  level: Dimension,
  frame: Box
) {
  const { text, size } = mark;
  const [[x, y], [u, v]] = line;
  const span = Math.hypot(u - x, v - y);
  if (span < 1) return null;
  const dx = (u - x) / span,
    dy = (v - y) / span;
  const sign =
    Math.sign(level) *
    (dy * ((x + u) / 2 - axis[0]) > dx * ((y + v) / 2 - axis[1]) ? -1 : 1);
  const distance = spacing(level);
  const at = (along: number, out = distance): Vec => [
    x + along * dx - sign * out * dy,
    y + along * dy + sign * out * dx,
  ];
  const lines: FigureLine[] = [];
  const stroke = (a: Vec, b: Vec) =>
    lines.push({ line: [a, b], style: 'solid', weight: 1 });
  // Recess extension lines to clear the vertex names.
  for (const t of [0, span]) stroke(at(t, 18), at(t, distance + 4));
  const half = span / 2;
  const ratio = (size ?? 13) / 13;
  const w = 4 + 5 * text.length * ratio;
  const gap = Math.abs(dx) * w + Math.abs(dy) * 10 * ratio;
  const inline = half >= gap + 9;
  const offset = inline ? 0 : Math.abs(dy) * w + Math.abs(dx) * 11 * ratio;
  const label = caption(frame, at(half, distance + offset), mark, 13);
  // Move the gap with the caption and close it once the text clears the line.
  const mid = at(half);
  const uLabel = label.at[0] - mid[0],
    vLabel = label.at[1] - mid[1];
  const centre = half + dx * uLabel + dy * vLabel;
  if (
    Math.abs(dx * vLabel - dy * uLabel) <
      Math.abs(dy) * w + Math.abs(dx) * 10 * ratio &&
    (inline || mark.labelOffset)
  ) {
    if (centre > gap) stroke(at(0), at(Math.min(span, centre - gap)));
    if (centre + gap < span) stroke(at(Math.max(0, centre + gap)), at(span));
  } else stroke(at(0), at(span));
  const tip = Math.min(7, span / 3);
  const chevrons = [0, span].map((t) => {
    const tail = t === 0 ? tip : span - tip;
    return [at(tail, distance - tip / 2), at(t), at(tail, distance + tip / 2)];
  });
  return { chevrons, label, lines };
}

/** The line in a face from `at` best seen beside the line to `other`: of every
 * direction round it, the one standing most square to it on the screen. */
function bestSeen(p: Projection, flat: Flat, at: Vec3, other: Vec3): Vec3 {
  const { solid } = p;
  const { normal } = planeOf(solid, flat);
  const first =
    flat.radius === null
      ? unit(
          sub(solid.vertices[flat.corners[1]], solid.vertices[flat.corners[0]])
        )
      : ([1, 0, 0] as Vec3);
  const second = cross(normal, first);
  const corner = p.onScreen(at);
  const toOther = sub2(p.onScreen(other), corner);
  let best = add(at, first);
  let most = -1;
  // Opposite arms project to equal areas. Sample a half-turn and pick the clockwise arm.
  for (let step = 0; step < 12; step++) {
    const t = (step / 24) * Math.PI * 2;
    const arm = add(mul(first, Math.cos(t)), mul(second, Math.sin(t)));
    const to = add(at, arm);
    const [dx, dy] = sub2(p.onScreen(to), corner);
    const turn = toOther[0] * dy - toOther[1] * dx;
    if (Math.abs(turn) > most) {
      most = Math.abs(turn);
      best = turn < 0 ? sub(at, arm) : to;
    }
  }
  return best;
}
const sub2 = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1]];

/** Room a card leaves round its solid for names and lengths: the mock's 36 px,
 * less on a small card. */
function cardPad(
  w: number,
  h: number,
  form: SolidForm,
  marks: readonly SolidMark[]
) {
  const side = Math.min(w, h);
  let pad = Math.min(36, 0.18 * side);
  if (marks.some((m) => m.type === 'length' && m.dimension))
    for (const m of placedMarks(form, marks))
      if (m.type === 'length' && m.dimension && m.text)
        pad = Math.max(
          pad,
          Math.min(
            side * 0.28,
            spacing(m.dimension) +
              Math.max(12, 4 + 5 * m.text.length * ((m.size ?? 13) / 13))
          )
        );
  return pad;
}

/** Added segment `id`'s length in the solid's units, its ends resolved
 * through the other segments (a point on one, a crossing, a plane's hit);
 * null while it is undefined. */
export function segmentLength(
  form: SolidForm,
  stored: readonly SolidMark[],
  id: string
) {
  const ends = withSegments(
    solidOf(form),
    placedMarks(form, stored)
  ).segments?.get(id);
  return ends ? length3(sub(ends[0], ends[1])) : null;
}

/** The ids of stored marks undefined now: an added segment or a point whose
 * source segments no longer meet, and a length on such a segment. They stay
 * stored, hidden, until their sources meet again or they are removed. */
export function undefinedMarks(form: SolidForm, stored: readonly SolidMark[]) {
  const marks = placedMarks(form, stored);
  const solid = withSegments(solidOf(form), marks);
  const lines = solid.segments ?? new Map<string, [Vec3, Vec3]>();
  return new Set(
    marks
      .filter(
        (mark) =>
          (mark.type === 'segment' && !lines.has(mark.id)) ||
          (mark.type === 'length' &&
            'segment' in mark.at &&
            !lines.has(mark.at.segment)) ||
          refsOf(mark).some((ref) => 'segment' in ref && !pointOf(solid, ref))
      )
      .map(({ id }) => id)
  );
}

/** A solid's projection filling a card of `w` by `h`. */
export const cardProjection = (
  form: SolidForm,
  turn: Turn,
  marks: readonly SolidMark[],
  w: number,
  h: number
) =>
  project(form, turn, { h, w, x: 0, y: 0 }, 'box', cardPad(w, h, form, marks));

/** A solid drawn to fill a card of `w` by `h`. */
export const cardFigure = (
  form: SolidForm,
  turn: Turn,
  look: HiddenEdges,
  marks: readonly SolidMark[],
  w: number,
  h: number
) => figureOf(cardProjection(form, turn, marks, w, h), look, marks);
