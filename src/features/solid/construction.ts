import type { PointRef, SolidForm } from './form';
import {
  add,
  cross,
  dot,
  EPS,
  edgeKey,
  length3,
  mean,
  mul,
  solidOf,
  sub,
  unit,
  type Vec,
  type Vec3,
} from './mesh';
import { type Surface, validSurface } from './surface';

export type Edge = [number, number];
export function edgesOf(s: Surface) {
  const edges = new Map<string, Edge>();
  for (const face of s.faces)
    for (const [i, a] of face.entries()) {
      const b = face[(i + 1) % face.length];
      const key = edgeKey(a, b);
      if (!edges.has(key)) edges.set(key, [a, b]);
    }
  return [...edges.values()];
}
const checked = (vertices: Vec3[], faces: number[][]): Surface | null =>
  validSurface(vertices, faces) ? { faces, kind: 'surface', vertices } : null;
export function fromPreset(form: SolidForm) {
  if (
    form.length !== 1 ||
    ![
      'cube',
      'cuboid',
      'prism',
      'pyramid',
      'triangularPyramid',
      'rectangularPyramid',
    ].includes(form[0].kind)
  )
    return null;
  const mesh = solidOf(form);
  const ids = mesh.parts[0].corners;
  return checked(
    ids.map((i) => mesh.vertices[i]),
    mesh.faces.map((f) => f.corners.map((i) => ids.indexOf(i)))
  );
}
const normal = ([a, b, c]: Vec3[]) => unit(cross(sub(b, a), sub(c, a)));
// Divide a simple indented base into as few convex panels as possible.
// The eight-corner limit keeps the search small. Requiring the same winding
// in every piece excludes diagonals outside the polygon.
function panels(points: Vec[]): number[][] | null {
  const n = points.length;
  if (n < 3 || n > 8) return null;
  const ids = points.map((_, i) => i);
  const side = (i: number, j: number, k: number) => {
    const [x, y] = points[i],
      [u, v] = points[j],
      [a, b] = points[k];
    return (u - x) * (b - y) - (v - y) * (a - x);
  };
  let area = 0;
  for (const a of ids) {
    const b = (a + 1) % n;
    if (Math.abs(side(a, b, (b + 1) % n)) <= EPS) return null;
    area += side(0, a, b);
    for (let c = a + 2; c < n; c++) {
      const d = (c + 1) % n;
      if (d === a) continue;
      if (
        side(a, b, c) * side(a, b, d) > 0 ||
        side(c, d, a) * side(c, d, b) > 0
      )
        continue;
      const overlaps = (k: number) => {
        const p = points[a][k],
          q = points[b][k],
          r = points[c][k],
          s = points[d][k];
        return (
          Math.min(p, q) <= Math.max(r, s) && Math.min(r, s) <= Math.max(p, q)
        );
      };
      if (overlaps(0) && overlaps(1)) return null;
    }
  }
  if (Math.abs(area) <= EPS) return null;
  const split = (loop: number[]): number[][] | null => {
    const size = loop.length;
    const reflex = loop.findIndex(
      (b, i) =>
        area * side(loop[(i + size - 1) % size], b, loop[(i + 1) % size]) <= EPS
    );
    if (reflex === -1) return [loop];
    const start = [...loop.slice(reflex), ...loop.slice(0, reflex)];
    let best: number[][] | null = null;
    for (let i = 2; i < size - 1; i++) {
      const left = split(start.slice(0, i + 1));
      if (!left) continue;
      const right = split([start[0], ...start.slice(i)]);
      if (right && (!best || left.length + right.length < best.length))
        best = [...left, ...right];
    }
    return best;
  };
  return split(ids);
}
export function sheetOf(points: Vec[]) {
  const faces = panels(points);
  return faces
    ? checked(
        points.map(([x, y]) => [x, 0, -y]),
        faces
      )
    : null;
}
export function areaOf(s: Surface, face: number[]) {
  const ps = face.map((i) => s.vertices[i]);
  return ps
    .slice(2)
    .reduce(
      (sum, c, i) =>
        sum + length3(cross(sub(ps[i + 1], ps[0]), sub(c, ps[0]))) / 2,
      0
    );
}

export function raiseAxes(points: Vec3[]) {
  const along = unit(sub(points[1], points[0]));
  // Use the whole outline for its winding. A drawn base can start
  // at a reflex corner, and its first triangle may face the other way.
  const n = unit(
    points.reduce<Vec3>(
      (sum, a, i) => add(sum, cross(a, points[(i + 1) % points.length])),
      [0, 0, 0]
    )
  );
  const across = cross(n, along);
  return { across, along, n };
}

export type RaiseOptions = {
  // Offsets are in face units along the first edge and across it towards
  // the polygon. A turn of the camera never changes either direction.
  shift: Vec;
  footprint: number;
  position: Vec;
};

export function extrude(
  s: Surface,
  index: number,
  kind: 'prism' | 'pyramid',
  height: number,
  drawnBase = false,
  options?: RaiseOptions
) {
  if (!(height > 0 && height <= 40)) return null;
  const face = drawnBase ? s.vertices.map((_, i) => i) : s.faces[index];
  const points = face.map((i) => s.vertices[i]);
  const centre = mean(points);
  let up: Vec3 = drawnBase ? [0, 1, 0] : normal(points);
  const sheet = drawnBase || s.faces.length === 1;
  if (sheet ? up[1] < 0 : dot(up, sub(centre, mean(s.vertices))) < 0)
    up = mul(up, -1);
  // Only build on a supporting face. Its outward half-space must be clear.
  if (!sheet && s.vertices.some((p) => dot(up, sub(p, centre)) > EPS))
    return null;
  const vertices = s.vertices.slice();
  const inset = options && options.footprint !== 100;
  const faces =
    sheet && !inset ? s.faces.slice() : s.faces.filter((_, i) => i !== index);
  let bottom = face;
  let rise = mul(up, height);
  if (options) {
    const { footprint, position, shift } = options;
    if (!(footprint > 0 && footprint <= 100) || (drawnBase && inset))
      return null;
    const { along, across, n } = raiseAxes(points);
    const offset = ([u, v]: Vec) => add(mul(along, u), mul(across, v));
    rise = add(rise, offset(shift));
    if (inset) {
      // The centre of this similarity must be strictly inside the face.
      // The exposed ring then consists of convex panels with shared edges.
      const ratio = footprint / 100;
      const displacement = offset(position);
      const focus = add(centre, mul(displacement, 1 / (1 - ratio)));
      for (const [i, a] of points.entries()) {
        const b = points[(i + 1) % points.length];
        if (dot(cross(n, sub(b, a)), sub(focus, a)) <= EPS) return null;
      }
      bottom = points.map(
        (a) =>
          vertices.push(
            add(add(centre, displacement), mul(sub(a, centre), ratio))
          ) - 1
      );
      for (const [i, a] of face.entries()) {
        const j = (i + 1) % face.length;
        faces.push([a, face[j], bottom[j], bottom[i]]);
      }
    }
  }
  const base = bottom.map((i) => vertices[i]);
  const raised = (v: Vec3) => vertices.push(add(v, rise)) - 1;
  const top = kind === 'prism' ? base.map(raised) : [raised(mean(base))];
  if (kind === 'prism') {
    if (drawnBase) for (const f of s.faces) faces.push(f.map((i) => top[i]));
    else faces.push(top);
  }
  for (const [i, a] of bottom.entries()) {
    const j = (i + 1) % bottom.length;
    faces.push(
      kind === 'prism' ? [a, bottom[j], top[j], top[i]] : [a, bottom[j], top[0]]
    );
  }
  return checked(vertices, faces);
}

// Locate points by their edge or vertex, independent of the current turn.
export type Site = { a: number; b: number; t: number };
const invalidSite = ({ a, b, t }: Site) => a !== b && !(t >= 0.01 && t <= 0.99);
export const locationOf = (s: Surface, { a, b, t }: Site) =>
  add(s.vertices[a], mul(sub(s.vertices[b], s.vertices[a]), t));
export function sitesOf(s: Surface) {
  return [
    ...s.vertices.map((_, a) => ({ a, b: a, t: 0 })),
    ...edgesOf(s).map(([a, b]) => ({ a, b, t: 0.5 })),
  ];
}
export function crease(s: Surface, sites: Site[]) {
  if (s.faces.length !== 1 || sites.length !== 2 || sites.some(invalidSite))
    return null;
  const vertices = s.vertices.slice();
  const loop: number[] = [];
  const ends: number[] = [];
  const face = s.faces[0];
  for (const [i, a] of face.entries()) {
    const b = face[(i + 1) % face.length];
    loop.push(a);
    if (sites.some((p) => p.a === a && p.b === a)) ends.push(loop.length - 1);
    for (const p of sites)
      if (p.a === a && p.b === b) {
        ends.push(loop.length);
        loop.push(vertices.push(locationOf(s, p)) - 1);
      }
  }
  if (ends.length !== 2) return null;
  const [l, r] = ends;
  return checked(vertices, [
    loop.slice(l, r + 1),
    [...loop.slice(r), ...loop.slice(0, l + 1)],
  ]);
}

export type Hinge = {
  edge: Edge;
  moving: number[];
  angle: number;
  face: number;
};
export function hinges(s: Surface) {
  const out: Hinge[] = [];
  for (const edge of edgesOf(s)) {
    const [a, b] = edge;
    const pair = s.faces.filter((f) => f.includes(a) && f.includes(b));
    if (pair.length !== 2) continue;
    // Removing the hinge must disconnect the panels. Any vertex shared
    // elsewhere would tear the sheet or bend a closed polyhedron.
    const group = (face: number[]) => {
      const set = new Set(face.filter((i) => i !== a && i !== b));
      for (let size = -1; size !== set.size; ) {
        size = set.size;
        for (const f of s.faces)
          if (f.some((i) => set.has(i)))
            for (const i of f) if (i !== a && i !== b) set.add(i);
      }
      return [...set];
    };
    const first = group(pair[0]);
    if (pair[1].some((i) => first.includes(i))) continue;
    const origin = s.vertices[a],
      axis = unit(sub(s.vertices[b], origin));
    const arm = (f: number[]) =>
      unit(cross(axis, sub(mean(f.map((i) => s.vertices[i])), origin)));
    for (const [i, face] of pair.entries()) {
      const fixed = mul(arm(pair[1 - i]), -1),
        free = arm(face);
      const angle =
        (Math.atan2(dot(axis, cross(fixed, free)), dot(fixed, free)) * 180) /
        Math.PI;
      out.push({
        angle,
        edge,
        face: s.faces.indexOf(face),
        moving: i === 0 ? first : group(face),
      });
    }
  }
  return out;
}
export function fold(s: Surface, h: Hinge, degrees: number) {
  if (!(Math.abs(degrees) < 180)) return null;
  const [a, b] = h.edge.map((i) => s.vertices[i]);
  const u = unit(sub(b, a));
  const r = ((degrees - h.angle) * Math.PI) / 180;
  const vertices = s.vertices.map((p, i) => {
    if (!h.moving.includes(i)) return p;
    const v = sub(p, a);
    return add(
      a,
      add(
        mul(v, Math.cos(r)),
        add(
          mul(cross(u, v), Math.sin(r)),
          mul(u, dot(u, v) * (1 - Math.cos(r)))
        )
      )
    );
  });
  return checked(vertices, s.faces);
}

// A cut through a closed convex polyhedron has a single convex section.
// Keep both halves independently available within the stored shape bounds.
export function canSection(s: Surface) {
  if (s.faces.reduce((sum, f) => sum + f.length, 0) !== 2 * edgesOf(s).length)
    return false;
  return s.faces.every((f) => {
    const n = normal(f.map((i) => s.vertices[i]));
    const d = s.vertices.map((v) => dot(n, sub(v, s.vertices[f[0]])));
    return Math.max(...d) <= EPS || Math.min(...d) >= -EPS;
  });
}
// A face pick is local to the draft. The editor discards it if the source changes.
export type CutSite = Site | { face: number; point: Vec3 };
export const cutPoint = (s: Surface, site: CutSite) =>
  'point' in site ? site.point : locationOf(s, site);
export function sliceSolid(s: Surface, sites: CutSite[]) {
  if (
    sites.length !== 3 ||
    sites.some((site) => 'a' in site && invalidSite(site)) ||
    !canSection(s)
  )
    return null;
  const points = sites.map((p) => cutPoint(s, p));
  const n = normal(points);
  if (!length3(n)) return null;
  return splitPlane(
    s,
    n,
    s.vertices.map((p) => dot(n, sub(p, points[0])))
  );
}

/** For each corner of a cut's kept half, the source corner it was, or -1 for a
 * new corner on the cut: kept corners are copied unchanged. */
export const cutSources = (source: Surface, half: Surface) =>
  half.vertices.map((v) =>
    source.vertices.findIndex((p) => p.every((n, i) => n === v[i]))
  );

// Measure inward along a unit normal. The selected face always belongs
// to the negative half, even on a custom mesh with reversed winding.
function basePlane(s: Surface, face: number) {
  const points = s.faces[face].map((i) => s.vertices[i]);
  const axis = normal(points);
  const n =
    dot(axis, sub(mean(s.vertices), points[0])) < 0 ? mul(axis, -1) : axis;
  const distances = s.vertices.map((p) => dot(n, sub(p, points[0])));
  return { distances, n };
}

export function parallelDepth(s: Surface, face: number) {
  return Math.max(...basePlane(s, face).distances);
}

export function sliceParallel(s: Surface, face: number, height: number) {
  if (!Number.isFinite(height) || !s.faces[face] || !canSection(s)) return null;
  const { distances, n } = basePlane(s, face);
  return splitPlane(
    s,
    n,
    distances.map((d) => d - height)
  );
}

function splitPlane(s: Surface, n: Vec3, d: number[]) {
  if (Math.max(...d) <= EPS || Math.min(...d) >= -EPS) return null;
  const vertices = s.vertices.slice();
  // Keep intersections attached to the actual corners and edge fractions.
  // A fourth (or later) corner need not be one of the three picked sites.
  const refs: PointRef[] = s.vertices.map((_, corner) => ({ corner, part: 0 }));
  const plane = d.flatMap((v, i) => (Math.abs(v) <= EPS ? [i] : []));
  const crossings = new Map<string, number>();
  for (const [a, b] of edgesOf(s)) {
    if (Math.min(d[a], d[b]) >= -EPS || Math.max(d[a], d[b]) <= EPS) continue;
    const t = d[a] / (d[a] - d[b]);
    // Round as net poses do, so a cut stores no floating-point noise.
    const at = locationOf(s, { a, b, t }).map((n) => Number(n.toFixed(10)));
    const i = vertices.push(at as Vec3) - 1;
    refs.push({ edge: [a, b], part: 0, t });
    plane.push(i);
    crossings.set(edgeKey(a, b), i);
  }
  const centre = mean(plane.map((i) => vertices[i]));
  const x = unit(sub(vertices[plane[0]], centre)),
    y = cross(n, x);
  const angle = (i: number) => {
    const v = sub(vertices[i], centre);
    return Math.atan2(dot(y, v), dot(x, v));
  };
  plane.sort((a, b) => angle(a) - angle(b));
  // Adjacent coplanar panels can leave a straight turn on a section boundary.
  const rim = plane.filter((i, k) => {
    const a = vertices[plane[(k + plane.length - 1) % plane.length]],
      b = vertices[plane[(k + 1) % plane.length]];
    return length3(cross(sub(vertices[i], a), sub(b, a))) > EPS;
  });
  const section = checked(
    rim.map((i) => vertices[i]),
    [rim.map((_, i) => i)]
  );
  if (!section) return null;
  const half = (sign: number) => {
    const faces = [rim];
    for (const face of s.faces) {
      const f: number[] = [];
      for (const [i, a] of face.entries()) {
        const b = face[(i + 1) % face.length];
        if (sign * d[a] >= -EPS) f.push(a);
        const j = crossings.get(edgeKey(a, b));
        if (j !== undefined) f.push(j);
      }
      if (f.length >= 3) faces.push(f);
    }
    const ids = [...new Set(faces.flat())].sort((a, b) => a - b);
    const result = checked(
      ids.map((i) => vertices[i]),
      faces.map((f) => f.map((i) => ids.indexOf(i)))
    );
    return result && canSection(result) ? result : null;
  };
  return {
    // Clip original edges on the discarded side, never dot the new rim.
    // A sliver can exceed the face cap even though the kept side fits.
    discarded(kept: 'positive' | 'negative') {
      const away = (i: number) => (kept === 'positive' ? -d[i] : d[i]) > EPS;
      const lines: [Vec3, Vec3][] = [];
      for (const [a, b] of edgesOf(s)) {
        if (!away(a) && !away(b)) continue;
        const j = crossings.get(edgeKey(a, b));
        lines.push([
          vertices[j !== undefined && !away(a) ? j : a],
          vertices[j !== undefined && !away(b) ? j : b],
        ]);
      }
      return lines;
    },
    negative: half(-1),
    outline: rim.map((i) => refs[i]),
    positive: half(1),
    section,
  };
}
