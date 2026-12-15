import { edgesOf } from './construction';
import { deformed, intersects } from './deform';
import { type Turn, turned, unturned } from './figure';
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

export type Selection =
  | { kind: 'vertex'; index: number; others?: number[] }
  | { kind: 'edge'; index: number; ends?: [number, number] }
  | { kind: 'face'; index: number };
export type FreeMove = { axis?: number; multi: boolean };
export const firstVertex: Selection = { index: 0, kind: 'vertex' };
export const axes: Vec3[] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];

export const selectedIndices = (s: Surface, sel: Selection) =>
  sel.kind === 'face'
    ? s.faces[sel.index]
    : sel.kind === 'edge'
      ? (sel.ends ?? edgesOf(s)[sel.index])
      : [sel.index, ...(sel.others ?? [])];

export function toggleVertex(sel: Selection, index: number): Selection {
  if (sel.kind !== 'vertex') return { index, kind: 'vertex' };
  const group = [sel.index, ...(sel.others ?? [])];
  const ids =
    group.includes(index) && group.length > 1
      ? group.filter((i) => i !== index)
      : [index, ...group.filter((i) => i !== index)];
  return { index: ids[0], kind: 'vertex', others: ids.slice(1) };
}
export const selectedPosition = (s: Surface, sel: Selection) =>
  mean(selectedIndices(s, sel).map((i) => s.vertices[i]));

export function translated(
  s: Surface,
  sel: Selection,
  by: Vec3,
  free = false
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
  if (free) return deformed(s, vertices, moving);
  if (!validSurface(vertices, s.faces)) return null;
  const next = { ...s, vertices };
  return intersects(next) ? null : next;
}

// A face constrains translation when two independent directions within
// it stay fixed. Two parallel edges can still move apart like a hinge.
export function constraints(s: Surface, selected: number[]) {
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

export function fixedCorner(s: Surface, i: number) {
  const normals = constraints(s, [i]);
  if (normals.length < 3) return false;
  const line = unit(cross(normals[0], normals[1]));
  return normals.some((n) => Math.abs(dot(line, n)) > EPS);
}

function alongLine(direction: Vec3, turn: Turn, [x, y]: Vec): Vec3 | null {
  const [dx, dy] = turned(direction, turn);
  const span = dx * dx + dy * dy;
  if (span < 0.01) return null;
  const length = (x * dx - y * dy) / span;
  return mul(direction, Math.round(length * 100) / 100);
}

/** Screen motion in model units.
 * A vertex shared by two planar sides slides along their intersection. */
export function dragDelta(
  s: Surface,
  sel: Selection,
  turn: Turn,
  delta: Vec,
  free?: FreeMove
): Vec3 | null {
  if (free?.axis !== undefined) return alongLine(axes[free.axis], turn, delta);
  const normals = free ? [] : constraints(s, selectedIndices(s, sel));
  if (normals.length >= 2) {
    const line = unit(cross(normals[0], normals[1]));
    if (normals.some((n) => Math.abs(dot(line, n)) > EPS)) return null;
    return alongLine(line, turn, delta);
  }
  if (normals.length) return planeDelta(normals[0], turn, delta);
  return unturned([delta[0], -delta[1], 0], turn).map(
    (n) => Math.round(100 * n) / 100
  ) as Vec3;
}

export function planeDelta(n: Vec3, turn: Turn, delta: Vec) {
  const motion = unturned([delta[0], -delta[1], 0], turn);
  const eye = unturned([0, 0, 1], turn);
  const cosine = dot(n, eye);
  if (Math.abs(cosine) < 0.1)
    return alongLine(unit(cross(eye, n)), turn, delta);
  return sub(motion, mul(eye, dot(motion, n) / cosine));
}
