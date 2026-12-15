import { BOARD_CATALOG } from '@/api/board.generated';
import { canSection } from './construction';
import { intersects } from './deform';
import {
  add,
  cross,
  dot,
  EPS,
  edgeKey,
  length3,
  mean,
  mul,
  sub,
  unit,
  type Vec3,
} from './mesh';
import { type Surface, validSurface } from './surface';

type Join = { face: number; parent: number; a: number; b: number };
export type Layout = {
  parents: number[];
  // All poses use the same frame around the base, including the closed one.
  centre: Vec3;
  radius: number;
  pose: (open: number) => Surface | null;
};
const { SOLID_VERTICES_MAX } = BOARD_CATALOG.limits;
export function fitsNet(s: Surface) {
  // Each child borrows its two hinge vertices and gets fresh slots for the rest.
  return (
    2 + s.faces.reduce((n, f) => n + f.length - 2, 0) <= SOLID_VERTICES_MAX
  );
}

function centreOfBox(points: Vec3[]): Vec3 {
  const mid = (i: number) => {
    const values = points.map((p) => p[i]);
    return (Math.min(...values) + Math.max(...values)) / 2;
  };
  return [mid(0), mid(1), mid(2)];
}

// Flat convex polygons may share a boundary, never an area.
function overlaps(a: Vec3[], b: Vec3[]) {
  const separates = (left: Vec3[], right: Vec3[]) =>
    left.some((p, i) => {
      const [x, y] = sub(left[(i + 1) % left.length], p);
      const axis = unit([-y, x, 0]);
      const l = left.map((v) => dot(v, axis)),
        r = right.map((v) => dot(v, axis));
      return (
        Math.max(...l) <= Math.min(...r) + EPS ||
        Math.max(...r) <= Math.min(...l) + EPS
      );
    });
  return !separates(a, b) && !separates(b, a);
}

function plan(
  s: Surface,
  base: number,
  tree: Join[],
  normals: Vec3[]
): Layout | null {
  const origin = s.vertices[s.faces[base][0]];
  const x = unit(sub(s.vertices[s.faces[base][1]], origin));
  const z = normals[base],
    y = cross(z, x);
  const local = (p: Vec3): Vec3 => {
    const v = sub(p, origin);
    return [dot(v, x), dot(v, y), dot(v, z)];
  };
  const faces: number[][] = s.faces.map(() => []);
  const parents = s.faces.map((_, i) => i);
  faces[base] = s.faces[base].map((_, i) => i);
  let count = faces[base].length;
  const bends = tree.map(({ face, parent, a, b }) => {
    parents[face] = parent;
    faces[face] = s.faces[face].map((v) =>
      v === a || v === b ? faces[parent][s.faces[parent].indexOf(v)] : count++
    );
    const pivot = s.vertices[a],
      axis = unit(sub(s.vertices[b], pivot));
    const angle = Math.atan2(
      dot(axis, cross(normals[face], normals[parent])),
      dot(normals[face], normals[parent])
    );
    return { angle, axis, face, parent, pivot };
  });
  // Count faces on each side of a hinge independently of the chosen base.
  // The ends of a strip have one face on the smaller side.
  const sizes = s.faces.map(() => 1);
  for (const { face, parent } of bends.slice().reverse())
    sizes[parent] += sizes[face];
  const rank = sizes.map((n) => Math.min(n, sizes.length - n, 3) - 2);
  let stagger = 1;
  // Compose rigid rotations from the leaves back to the fixed base. Never
  // integrate slider deltas, so returning to a setting reproduces its pose.
  const points = (open: number) => {
    if (open === 0) return s.vertices.map(local);
    const out = s.faces[base].map((i) => local(s.vertices[i]));
    const transforms: ((v: Vec3) => Vec3)[] = [];
    transforms[base] = local;
    for (const { face, parent, pivot, axis, angle } of bends) {
      // A smaller delay opens a hinge earlier. All hinges still reach
      // their exact closed and flat angles at the ends of the slider.
      const delay = stagger ** rank[face];
      const r = (angle * open) / (open + (100 - open) * delay),
        c = Math.cos(r),
        sin = Math.sin(r);
      const move = (v: Vec3) => {
        const d = sub(v, pivot);
        const spun = add(
          mul(d, c),
          add(mul(cross(axis, d), sin), mul(axis, dot(axis, d) * (1 - c)))
        );
        return transforms[parent](add(pivot, spun));
      };
      transforms[face] = move;
      for (const [i, id] of faces[face].entries())
        if (!out[id]) out[id] = move(s.vertices[s.faces[face][i]]);
    }
    return out;
  };
  const pose = (open: number): Surface | null => {
    const raw = points(open);
    const centre = centreOfBox(raw);
    const vertices = raw.map(
      (p) => sub(p, centre).map((n) => Number(n.toFixed(10))) as Vec3
    );
    const loops = open === 0 ? s.faces : faces;
    if (!validSurface(vertices, loops)) return null;
    const result: Surface = { faces: loops, kind: 'surface', vertices };
    if (open > 0 && open < 100 && intersects(result)) return null;
    if (open > 0)
      result.net = { faces: s.faces, open, parents, vertices: s.vertices };
    return result;
  };
  const flat = pose(100);
  if (!flat) return null;
  const panels = flat.faces.map((f) => f.map((i) => flat.vertices[i]));
  if (panels.some((p, i) => panels.slice(i + 1).some((q) => overlaps(p, q))))
    return null;
  // Select one smooth motion per layout, never switch speed mid-drag.
  // If equal rates collide, let the end panels swing clear first. The
  // probes keep planning bounded. pose() still checks each requested step.
  for (const rate of [1, 1.5, 2, 4, 8]) {
    stagger = rate;
    if (pose(1) && pose(25) && pose(50)) break;
    stagger = 1;
  }
  const samples = [0, 25, 50, 75, 100].flatMap(points);
  const centre = centreOfBox(samples);
  return {
    centre,
    parents,
    pose,
    radius: Math.max(...samples.map((v) => length3(sub(v, centre)))),
  };
}

// Try short branches first, then strips. Bound the search independently of
// how many spanning trees the solid has. Only run it when changing the base.
export function netLayouts(s: Surface, base: number): Layout[] {
  if (!s.faces[base] || !fitsNet(s) || !canSection(s)) return [];
  const middle = mean(s.vertices);
  const normals = s.faces.map((face) => {
    const [a, b, c] = face.map((i) => s.vertices[i]);
    const n = unit(cross(sub(b, a), sub(c, a)));
    return dot(n, sub(a, middle)) < 0 ? mul(n, -1) : n;
  });
  const links: Join[][] = s.faces.map(() => []);
  const seen = new Map<string, number>();
  for (const [face, f] of s.faces.entries())
    for (const [i, a] of f.entries()) {
      const b = f[(i + 1) % f.length],
        key = edgeKey(a, b),
        other = seen.get(key);
      if (other === undefined) seen.set(key, face);
      else {
        links[other].push({ a, b, face, parent: other });
        links[face].push({ a, b, face: other, parent: face });
      }
    }
  const layouts: Layout[] = [];
  const tried = new Set<string>();
  for (let seed = 0; seed < 48 && layouts.length < 8; seed++) {
    const tree: Join[] = [];
    const reached = new Set([base]);
    const frontier = links[base].slice();
    while (frontier.length && reached.size < s.faces.length) {
      const index =
        seed === 0
          ? 0
          : seed === 1
            ? frontier.length - 1
            : (seed * 13 + tree.length * 7) % frontier.length;
      const [join] = frontier.splice(index, 1);
      if (reached.has(join.face)) continue;
      tree.push(join);
      reached.add(join.face);
      frontier.push(...links[join.face]);
    }
    if (reached.size !== s.faces.length) break;
    const key = tree
      .map((j) => edgeKey(j.face, j.parent))
      .sort()
      .join(',');
    if (tried.has(key)) continue;
    tried.add(key);
    const layout = plan(s, base, tree, normals);
    if (layout) layouts.push(layout);
  }
  return layouts;
}
