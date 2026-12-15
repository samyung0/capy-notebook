import { edgesOf } from './construction';
import { add, cross, dot, EPS, mean, mul, sub, unit, type Vec3 } from './mesh';
import { planarConvex, type Surface, validSurface } from './surface';

function normal([a, b, c]: Vec3[]) {
  return unit(cross(sub(b, a), sub(c, a)));
}

// Clip ears only where a face has bent. Prefer an ear that supports the
// other corners so a pulled-out box corner makes a convex ridge.
function splitFace(
  ids: number[],
  vertices: Vec3[],
  outward: Vec3,
  winding: Vec3
): number[][] | null {
  const points = ids.map((i) => vertices[i]);
  if (planarConvex(points)) return [ids];
  if (ids.length <= 3) return null;
  const n = normal(points);
  if (points.every((p) => Math.abs(dot(n, sub(p, points[0]))) <= EPS))
    return null;
  let best = -1;
  let score = -1;
  for (const [i, b] of points.entries()) {
    const a = points[(i + ids.length - 1) % ids.length],
      c = points[(i + 1) % ids.length];
    const side = cross(sub(b, a), sub(c, a));
    if (dot(side, winding) <= EPS) continue;
    const rest = points.filter((p) => p !== b);
    if (
      !rest.every(
        (p) =>
          p === a || p === c || dot(cross(sub(c, a), sub(p, a)), winding) > EPS
      )
    )
      continue;
    const dir = dot(side, outward) < 0 ? mul(side, -1) : side;
    const support = rest.every((p) => dot(dir, sub(p, a)) <= EPS);
    const rank = (planarConvex(rest) ? 2 : 0) + (support ? 1 : 0);
    if (rank > score) {
      score = rank;
      best = i;
    }
  }
  if (best < 0) return null;
  const rest = splitFace(
    ids.filter((_, i) => i !== best),
    vertices,
    outward,
    winding
  );
  if (!rest) return null;
  return [
    ...rest,
    [
      ids[(best + ids.length - 1) % ids.length],
      ids[best],
      ids[(best + 1) % ids.length],
    ],
  ];
}

// Clip each possibly intersecting edge to the convex polygon in its plane.
// Shared sides and contact just at a shared corner are intentional.
export function intersects(s: Surface) {
  const edges = edgesOf(s);
  for (const face of s.faces) {
    const points = face.map((i) => s.vertices[i]);
    const n = normal(points);
    const distances = s.vertices.map((p) => dot(n, sub(p, points[0])));
    const sides = points.map((a, i) =>
      unit(cross(n, sub(points[(i + 1) % points.length], a)))
    );
    for (const [i, j] of edges) {
      if (face.includes(i) && face.includes(j)) continue;
      const x = distances[i],
        y = distances[j];
      if (Math.min(x, y) > EPS || Math.max(x, y) < -EPS) continue;
      const a = s.vertices[i],
        b = s.vertices[j];
      if (Math.abs(x) <= EPS && Math.abs(y) <= EPS) {
        let low = 0,
          high = 1;
        for (const [k, side] of sides.entries()) {
          const start = dot(side, sub(a, points[k])),
            end = dot(side, sub(b, points[k]));
          if (start < -EPS && end < -EPS) {
            high = -1;
            break;
          }
          if (start < -EPS) low = Math.max(low, start / (start - end));
          if (end < -EPS) high = Math.min(high, start / (start - end));
        }
        if (high - low > EPS) return true;
      } else if (!face.includes(i) && !face.includes(j)) {
        const hit = add(a, mul(sub(b, a), x / (x - y)));
        if (sides.every((side, k) => dot(side, sub(hit, points[k])) >= -EPS))
          return true;
      }
    }
  }
  return false;
}

// Only remove diagonals introduced during this editing session. A pair of
// triangles supplied by the author may describe a deliberate flat crease.
export function rejoinFlatFaces(next: Surface, original: number[][]): Surface {
  if (next.faces.length <= original.length) return next;
  const faces = next.faces.slice();
  const merged = new Set<number>();
  for (const [i, face] of original.entries()) {
    if (
      face.length <= 3 ||
      faces[i].length >= face.length ||
      !face.every((v) => next.vertices[v]) ||
      !planarConvex(face.map((v) => next.vertices[v]))
    )
      continue;
    const pieces = faces.flatMap((part, index) =>
      (index === i || index >= original.length) &&
      part.every((v) => face.includes(v))
        ? [index]
        : []
    );
    if (
      !pieces.includes(i) ||
      pieces.reduce((count, j) => count + faces[j].length - 2, 0) !==
        face.length - 2
    )
      continue;
    faces[i] = face;
    for (const j of pieces) if (j !== i) merged.add(j);
  }
  if (!merged.size) return next;
  const joined = faces.filter((_, i) => !merged.has(i));
  return validSurface(next.vertices, joined)
    ? { ...next, faces: joined }
    : next;
}

export function deformed(
  s: Surface,
  vertices: Vec3[],
  moving: number[]
): Surface | null {
  const faces = s.faces.slice();
  const centre = mean(s.vertices);
  for (const [i, face] of s.faces.entries()) {
    if (
      face.length <= 3 ||
      !face.some((id) => moving.includes(id)) ||
      face.every((id) => moving.includes(id))
    )
      continue;
    const before = face.map((id) => s.vertices[id]);
    const winding = normal(before);
    const outward =
      dot(winding, sub(before[0], centre)) < 0 ? mul(winding, -1) : winding;
    const split = splitFace(face, vertices, outward, winding);
    if (!split) return null;
    faces[i] = split[0];
    faces.push(...split.slice(1));
  }
  if (!validSurface(vertices, faces)) return null;
  const next = { ...s, faces, vertices };
  return intersects(next) ? null : next;
}
