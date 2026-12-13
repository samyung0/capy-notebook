import { type Turn, turned, unturned } from './figure';
import { SIZE_STEP } from './form';
import {
  add,
  cross,
  dot,
  EPS,
  length3,
  mean,
  mul,
  sub,
  unit,
  type Vec,
  type Vec3,
} from './mesh';
import { type Surface, validSurface } from './surface';

export type Selection = { kind: 'vertex' | 'face'; index: number };
export const firstVertex: Selection = { index: 0, kind: 'vertex' };
export const axes: Vec3[] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];

export const selectedIndices = (s: Surface, sel: Selection) =>
  sel.kind === 'face' ? s.faces[sel.index] : [sel.index];
export const selectedPosition = (s: Surface, sel: Selection) =>
  mean(selectedIndices(s, sel).map((i) => s.vertices[i]));

export function translated(
  s: Surface,
  sel: Selection,
  by: Vec3
): Surface | null {
  const moving = selectedIndices(s, sel);
  if (moving.length === s.vertices.length) return null;
  const vertices = s.vertices.map((p, i) =>
    moving.includes(i)
      ? (add(p, by).map((n, j) =>
          by[j] === 0 ? p[j] : Number(n.toFixed(10))
        ) as Vec3)
      : p
  );
  return validSurface(vertices, s.faces) ? { ...s, vertices } : null;
}

// A face constrains translation when two independent directions within
// it stay fixed. Two parallel edges can still move apart like a hinge.
function constraints(s: Surface, selected: number[]) {
  const normals: Vec3[] = [];
  for (const face of s.faces) {
    if (face.length < 4) continue;
    const moving = face.filter((i) => selected.includes(i));
    const still = face.filter((i) => !selected.includes(i));
    if (!moving.length || !still.length) continue;
    const edges = [moving, still].flatMap((ids) =>
      ids.slice(1).map((i) => sub(s.vertices[i], s.vertices[ids[0]]))
    );
    const normal = edges
      .slice(1)
      .map((edge) => cross(edges[0], edge))
      .find((n) => length3(n) >= EPS);
    if (!normal) continue;
    const n = unit(normal);
    if (normals.every((other) => length3(cross(n, other)) > EPS))
      normals.push(n);
  }
  return normals;
}

export function fixedAxes(s: Surface, sel: Selection) {
  const indices = selectedIndices(s, sel);
  const normals = constraints(s, indices);
  return axes.map(
    (axis) =>
      indices.length === s.vertices.length ||
      normals.some((n) => Math.abs(dot(axis, n)) > EPS)
  );
}

function alongLine(
  direction: Vec3,
  turn: Turn,
  [x, y]: Vec,
  step: number
): Vec3 | null {
  const [dx, dy] = turned(direction, turn);
  const span = dx * dx + dy * dy;
  if (span < 0.01) return null;
  const length = (x * dx - y * dy) / span;
  return mul(direction, Math.round(length / step) * step);
}

/** Screen motion in model units. Arrows step along a single world axis.
 * A vertex shared by two planar sides slides along their intersection. */
export function dragDelta(
  s: Surface,
  sel: Selection,
  turn: Turn,
  delta: Vec,
  axis?: number
): Vec3 | null {
  if (axis !== undefined) return alongLine(axes[axis], turn, delta, SIZE_STEP);
  const normals = constraints(s, selectedIndices(s, sel));
  if (normals.length >= 2) {
    const line = unit(cross(normals[0], normals[1]));
    if (normals.some((n) => Math.abs(dot(line, n)) > EPS)) return null;
    return alongLine(line, turn, delta, 0.01);
  }
  const [x, y] = delta;
  const motion = unturned([x, -y, 0], turn);
  if (!normals.length)
    return motion.map((n) => Math.round(100 * n) / 100) as Vec3;
  const n = normals[0];
  const eye = unturned([0, 0, 1], turn);
  const cosine = dot(n, eye);
  if (Math.abs(cosine) < 0.1)
    return alongLine(unit(cross(eye, n)), turn, delta, 0.01);
  return sub(motion, mul(eye, dot(motion, n) / cosine));
}
