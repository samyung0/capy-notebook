import { edgesOf } from './construction';
import { type Turn, turned } from './figure';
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
  type Vec3,
} from './mesh';
import { axes, constraints, translated } from './moveSurface';
import type { Surface } from './surface';

type Guide = {
  kind: 'vertex' | 'midpoint' | 'parallel' | 'perpendicular';
  from: Vec3;
  to: Vec3;
  reference?: [Vec3, Vec3];
};
export type Snap = { shape: Surface; guide: Guide };

/** Snap in model space, then compare distances in pixels. A guide must
 * be true in 3D even after the author rotates the solid. */
export function snapVertex(
  s: Surface,
  i: number,
  delta: Vec3,
  turn: Turn,
  scale: number
): Snap | null {
  const start = s.vertices[i],
    p = add(start, delta);
  const normals = constraints(s, [i]);
  const line = normals.length >= 2 ? unit(cross(normals[0], normals[1])) : null;
  const allowed = (v: Vec3) =>
    line
      ? mul(line, dot(line, v))
      : normals.length
        ? sub(v, mul(normals[0], dot(v, normals[0])))
        : v;
  const edges = edgesOf(s);
  let best = 7;
  let hit: Snap | null = null;
  function offer(correction: Vec3, guide: Guide) {
    if (length3(correction) * scale > 14) return;
    const [x, y] = turned(correction, turn);
    const dist = Math.hypot(x, y) * scale;
    if (dist >= best) return;
    const shape = translated(
      s,
      { index: i, kind: 'vertex' },
      add(delta, correction)
    );
    if (!shape) return;
    best = dist;
    hit = { guide, shape };
  }
  const align = (target: Vec3, kind: 'midpoint' | 'vertex') => {
    for (const axis of axes) {
      const dir = allowed(axis),
        gain = dot(dir, axis);
      if (gain < EPS) continue;
      const diff = dot(sub(target, p), axis);
      const correction = mul(dir, diff / gain);
      offer(correction, { from: target, kind, to: add(p, correction) });
    }
  };
  for (const [j, v] of s.vertices.entries()) if (i !== j) align(v, 'vertex');
  const neighbours = edges.flatMap(([a, b]) =>
    a === i ? [b] : b === i ? [a] : []
  );
  for (const [a, b] of edges) {
    if (a === i || b === i) continue;
    const reference: [Vec3, Vec3] = [s.vertices[a], s.vertices[b]];
    align(mean(reference), 'midpoint');
    const direction = unit(sub(reference[1], reference[0]));
    for (const j of neighbours) {
      const from = s.vertices[j],
        arm = sub(p, from);
      const dir = allowed(direction),
        gain = dot(direction, dir);
      if (gain > EPS) {
        const correction = mul(dir, -dot(arm, direction) / gain);
        offer(correction, {
          from,
          kind: 'perpendicular',
          reference,
          to: add(p, correction),
        });
      }
      const correction = sub(mul(direction, dot(arm, direction)), arm);
      if (
        length3(sub(correction, allowed(correction))) < EPS &&
        length3(allowed(arm)) > EPS
      )
        offer(correction, {
          from,
          kind: 'parallel',
          reference,
          to: add(p, correction),
        });
    }
  }
  return hit;
}
