import type {
  CornerRef,
  FaceRef,
  PlacedMark,
  PointRef,
  SolidForm,
  SolidKind,
} from './form';

/* A solid's geometry, from its stored parts (Epo 2026-12-05, B1; 2026-12-06,
 * S1/C1/H1): every part bottom up, each stacked part built on the top face of
 * the one below (sharing its corners or rim), the faces two parts share marked
 * inside, and the whole centred on its middle. A cylinder's, cone's or frustum's
 * side is strips of a rim of 48; a hemisphere's dome and a sphere are drawn from
 * their centre and radius. Points resolve from where they are stored, so a size
 * change keeps them in their places. */

export type Vec = [number, number];
export type Vec3 = [number, number, number];

export const sub = (a: Vec3, b: Vec3): Vec3 => [
  a[0] - b[0],
  a[1] - b[1],
  a[2] - b[2],
];
export const add = (a: Vec3, b: Vec3): Vec3 => [
  a[0] + b[0],
  a[1] + b[1],
  a[2] + b[2],
];
export const mul = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
export const dot = (a: Vec3, b: Vec3) =>
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const length3 = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
export const unit = (a: Vec3) => mul(a, 1 / (length3(a) || 1));
export const mean = (points: Vec3[]) =>
  mul(points.reduce(add, [0, 0, 0]), 1 / (points.length || 1));
const lerp = (a: Vec3, b: Vec3, t: number) => add(a, mul(sub(b, a), t));

/** How near counts as the same place, in a solid's units. */
export const EPS = 1e-6;
export const samePlace = (a: Vec3, b: Vec3) => length3(sub(a, b)) < EPS;

/** Sides of a round part's rims. */
const RIM = 48;

/** One face of the mesh: a polygon (a disc as its rim), a strip of a round side,
 * or a two-corner strip of a dome's edge. `internal` is a face two stacked parts
 * share, inside the whole. */
type MeshFace = {
  corners: number[];
  internal: boolean;
  /** Outward, unturned. */
  normal: Vec3;
  part: number;
};

/** A flat face marks may stand on: a polygon, or a disc (`radius`). */
export type Flat = {
  frame?: { first: Vec3; u: Vec3; v: Vec3; centre: { u: number; v: number } };
  /** A vertex at its middle. */
  centre: number;
  corners: number[];
  face: number;
  part: number;
  radius: number | null;
};

type PartShape = {
  /** Its own corner indices' vertices: a polyhedron's corners, a pyramid's or
   * cone's apex last, a sphere's centre. */
  corners: number[];
  /** A dome's or ball's middle vertex and radius. */
  dome: { centre: number; r: number } | null;
  ball: { centre: number; r: number } | null;
  /** Straight edges by its own corner indices. */
  edges: [number, number][];
  /** Its flat faces' indices in `flats`. */
  flats: number[];
  /** Straight lines up a round side, bottom rim vertex to top or apex. */
  generators: [number, number][];
  kind: SolidKind;
  /** A round side: radius at its bottom and top (a cone's top 0) and their
   * heights. */
  side: { r0: number; r1: number; y0: number; y1: number } | null;
};

export type Solid = {
  segments?: Map<string, [Vec3, Vec3]>;
  /** Each named corner, bottom up, as its default letter and first ref. */
  discarded: [number, number][];
  corners: { letter: string; ref: CornerRef; vertex: number }[];
  /** Each edge (by its vertices' key) with the faces beside it, inside ones
   * left out. */
  edges: Map<string, { a: number; b: number; faces: number[] }>;
  faces: MeshFace[];
  flats: Flat[];
  /** Polyhedron edges marks may stand on, by key, as their first part's. */
  markable: Map<string, { edge: [number, number]; part: number }>;
  parts: PartShape[];
  smooth: Set<string>;
  vertices: Vec3[];
};

export const edgeKey = (a: number, b: number) =>
  a < b ? `${a}-${b}` : `${b}-${a}`;

// Unfolding may split a vertex at the cuts. Face order and the order of
// corners within each face stay fixed, even when a different base is chosen.
export function netOrigins(
  faces: number[][],
  sourceFaces: number[][]
): number[] | null {
  if (faces.length !== sourceFaces.length) return null;
  const origins: number[] = [];
  for (const [i, face] of faces.entries()) {
    const source = sourceFaces[i];
    if (face.length !== source.length) return null;
    for (const [k, vertex] of face.entries()) {
      const previous = origins[vertex];
      if (previous !== undefined && previous !== source[k]) return null;
      origins[vertex] = source[k];
    }
  }
  return origins;
}

/** Corner letters, O and V kept for centres and apexes. */
export const LETTERS = 'ABCDEFGHIJKLMNPQRSTUWXYZ';

// Walk across opposite sides of flat quads. Only a closed band has an
// internal join here. An open strip (including a flat fold) keeps its lines.
function panelJoins(edges: Solid['edges'], faces: MeshFace[]) {
  const joins = new Set<string>();
  for (const [start, edge] of edges) {
    if (joins.has(start) || edge.faces.length !== 2) continue;
    const path = new Set<string>();
    let key = start;
    let from = edge.faces[0];
    const normal = faces[from].normal;
    while (!path.has(key)) {
      const next = edges.get(key);
      if (next?.faces.length !== 2) break;
      from = next.faces[0] === from ? next.faces[1] : next.faces[0];
      const face = faces[from];
      if (
        face.corners.length !== 4 ||
        length3(cross(normal, face.normal)) > EPS
      )
        break;
      path.add(key);
      const [a, b] = face.corners.filter((i) => i !== next.a && i !== next.b);
      key = edgeKey(a, b);
      if (key === start && from === edge.faces[0]) {
        for (const join of path) joins.add(join);
      }
    }
  }
  return joins;
}

const SOLIDS = new WeakMap<SolidForm, Solid>();
/** The solid a form builds, kept while the form is the same value. */
export function solidOf(form: SolidForm) {
  let solid = SOLIDS.get(form);
  if (!solid) {
    solid = build(form);
    SOLIDS.set(form, solid);
  }
  return solid;
}

function build(form: SolidForm): Solid {
  const vertices: Vec3[] = [];
  const faces: MeshFace[] = [];
  const flats: Flat[] = [];
  const parts: PartShape[] = [];
  const discarded: [number, number][] = [];
  const smooth = new Set<string>();
  const at = (p: Vec3) => vertices.push(p) - 1;
  /** The top face the next part stands on. */
  let under: {
    face: number;
    ids: number[];
    r: number;
    y: number;
  } | null = null;

  form.forEach((part, index) => {
    const stacked = index > 0 && under;
    const y0 = under?.y ?? 0;
    const shape: PartShape = {
      ball: null,
      corners: [],
      dome: null,
      edges: [],
      flats: [],
      generators: [],
      kind: part.kind,
      side: null,
    };
    const ring = (y: number, r: number) =>
      Array.from({ length: RIM }, (_, i) => {
        const t = (i / RIM) * Math.PI * 2;
        return at([r * Math.cos(t), y, r * Math.sin(t)]);
      });
    /** Polygons by vertex ids, outward by the part's middle. */
    const polygons: number[][] = [];
    const discs: { ids: number[]; r: number; up: boolean; y: number }[] = [];
    let next: typeof under = null;
    let bottomFlat = -1;

    const box = (bottom: number[], h: number) => {
      const top = bottom.map((id) => at(add(vertices[id], [0, h, 0])));
      shape.corners = [...bottom, ...top];
      const c = shape.corners;
      polygons.push(
        [c[0], c[1], c[2], c[3]],
        [c[4], c[5], c[6], c[7]],
        [c[0], c[1], c[5], c[4]],
        [c[3], c[2], c[6], c[7]],
        [c[0], c[3], c[7], c[4]],
        [c[1], c[2], c[6], c[5]]
      );
      bottomFlat = 0;
      return top;
    };
    const square = (w: number, d: number) =>
      (
        [
          [-w / 2, d / 2],
          [w / 2, d / 2],
          [w / 2, -d / 2],
          [-w / 2, -d / 2],
        ] as const
      ).map(([x, z]) => at([x, y0, z]));
    /** A round side between two rims (or a rim and an apex), in strips. */
    const roundSide = (bottom: number[], top: number[] | number) => {
      for (let i = 0; i < RIM; i++) {
        const j = (i + 1) % RIM;
        const up = typeof top === 'number' ? top : top[i];
        shape.generators.push([bottom[i], up]);
        smooth.add(edgeKey(bottom[i], up));
        faces.push({
          corners:
            typeof top === 'number'
              ? [bottom[i], bottom[j], top]
              : [bottom[i], bottom[j], top[j], top[i]],
          internal: false,
          normal: [0, 0, 0],
          part: index,
        });
      }
    };
    switch (part.kind) {
      case 'cube':
      case 'cuboid': {
        let bottom: number[];
        let h: number;
        if ('a' in part) {
          bottom = square(part.a, part.a);
          h = part.a;
        } else if ('w' in part) {
          bottom = square(part.w, part.d);
          h = part.h;
        } else {
          bottom = stacked ? stacked.ids : [];
          h = part.h;
        }
        const top = box(bottom, h);
        next = { face: 1, ids: top, r: 0, y: y0 + h };
        break;
      }
      case 'surface': {
        const centre = mean(part.vertices);
        shape.corners = part.vertices.map((p) => at(sub(p, centre)));
        for (const [a, b] of part.discarded ?? [])
          discarded.push([at(sub(a, centre)), at(sub(b, centre))]);
        for (const face of part.faces)
          polygons.push(face.map((i) => shape.corners[i]));
        break;
      }
      case 'prism': {
        if (!('l' in part)) break;
        const { h, l, w } = part;
        const end: Vec[] = [
          [-w / 2, 0],
          [w / 2, 0],
          [0, h],
        ];
        shape.corners = [
          ...end.map(([x, y]) => at([x, y, l / 2])),
          ...end.map(([x, y]) => at([x, y, -l / 2])),
        ];
        const c = shape.corners;
        polygons.push(
          [c[0], c[1], c[2]],
          [c[3], c[4], c[5]],
          [c[0], c[1], c[4], c[3]],
          [c[1], c[2], c[5], c[4]],
          [c[2], c[0], c[3], c[5]]
        );
        break;
      }
      case 'pyramid':
      case 'triangularPyramid':
      case 'rectangularPyramid': {
        let bottom: number[];
        if (stacked) bottom = stacked.ids;
        else if (part.kind === 'triangularPyramid') {
          const { w, d } = part;
          bottom = [
            at([-w / 2, y0, d / 2]),
            at([w / 2, y0, d / 2]),
            at([0, y0, -d / 2]),
          ];
        } else if ('w' in part)
          bottom = square(part.w, 'd' in part ? part.d : part.w);
        else break;
        // The foot of the height is the base centroid, one third of the
        // way back from AB on a triangular base.
        const apex = at(
          add(mean(bottom.map((id) => vertices[id])), [0, part.h, 0])
        );
        shape.corners = [...bottom, apex];
        polygons.push(bottom);
        for (const [i, a] of bottom.entries())
          polygons.push([a, bottom[(i + 1) % bottom.length], apex]);
        bottomFlat = 0;
        break;
      }
      case 'cylinder':
      case 'frustum': {
        if (!('r' in part)) break;
        const top = part.kind === 'frustum' ? part.t : part.r;
        const bottom = ring(y0, part.r);
        const upper = ring(y0 + part.h, top);
        discs.push(
          { ids: bottom, r: part.r, up: false, y: y0 },
          { ids: upper, r: top, up: true, y: y0 + part.h }
        );
        roundSide(bottom, upper);
        shape.side = { r0: part.r, r1: top, y0, y1: y0 + part.h };
        bottomFlat = 0;
        next = { face: 1, ids: upper, r: top, y: y0 + part.h };
        break;
      }
      case 'cone': {
        const r = stacked ? stacked.r : 'r' in part ? part.r : 0;
        const bottom = stacked ? stacked.ids : ring(y0, r);
        const apex = at([0, y0 + part.h, 0]);
        discs.push({ ids: bottom, r, up: false, y: y0 });
        roundSide(bottom, apex);
        shape.corners = [apex];
        shape.side = { r0: r, r1: 0, y0, y1: y0 + part.h };
        bottomFlat = 0;
        break;
      }
      case 'hemisphere': {
        const r = stacked ? stacked.r : 'r' in part ? part.r : 0;
        const bottom = stacked ? stacked.ids : ring(y0, r);
        discs.push({ ids: bottom, r, up: false, y: y0 });
        // Its dome beside each rim side, facing out level, for the rim's look.
        for (let i = 0; i < RIM; i++) {
          const t = ((i + 0.5) / RIM) * Math.PI * 2;
          faces.push({
            corners: [bottom[i], bottom[(i + 1) % RIM]],
            internal: false,
            normal: [Math.cos(t), 0, Math.sin(t)],
            part: index,
          });
        }
        shape.dome = { centre: at([0, y0, 0]), r };
        bottomFlat = 0;
        break;
      }
      case 'sphere': {
        const centre = at([0, part.r, 0]);
        shape.corners = [centre];
        shape.ball = { centre, r: part.r };
        break;
      }
    }

    // Outward normals by the part's middle; a disc faces straight down or up.
    const own = new Set([
      ...shape.corners,
      ...polygons.flat(),
      ...discs.flatMap(({ ids }) => ids),
      ...shape.generators.flat(),
    ]);
    const middle = mean([...own].map((id) => vertices[id]));
    for (const face of faces)
      if (face.part === index && !length3(face.normal)) {
        const [a, b, c] = face.corners.map((id) => vertices[id]);
        let normal = cross(sub(b, a), sub(c, a));
        const centre = mean(face.corners.map((id) => vertices[id]));
        if (dot(normal, sub(centre, middle)) < 0) normal = mul(normal, -1);
        face.normal = unit(normal);
      }
    const flatAt = (
      corners: number[],
      normal: Vec3,
      centre: Vec3,
      radius: number | null
    ) => {
      faces.push({ corners, internal: false, normal, part: index });
      flats.push({
        centre: at(centre),
        corners,
        face: faces.length - 1,
        frame:
          part.kind === 'surface' && corners.length > 3
            ? surfaceFrame(
                corners.map((i) => vertices[i]),
                centre
              )
            : undefined,
        part: index,
        radius,
      });
      shape.flats.push(flats.length - 1);
    };
    for (const corners of polygons) {
      const points = corners.map((id) => vertices[id]);
      const centre = mean(points);
      let normal = cross(sub(points[1], points[0]), sub(points[2], points[0]));
      if (dot(normal, sub(centre, middle)) < 0) normal = mul(normal, -1);
      flatAt(corners, unit(normal), centre, null);
    }
    for (const { ids, r, up, y } of discs)
      flatAt(ids, [0, up ? 1 : -1, 0], [0, y, 0], r);
    for (const corners of polygons)
      for (const [i, a] of corners.entries()) {
        const b = corners[(i + 1) % corners.length];
        const [x, y] = [a, b].map((id) => shape.corners.indexOf(id));
        if (!shape.edges.some(([p, q]) => edgeKey(p, q) === edgeKey(x, y)))
          shape.edges.push([x, y]);
      }

    // A stacked part's bottom and the face it stands on are inside the whole.
    if (stacked && bottomFlat >= 0) {
      faces[flats[shape.flats[bottomFlat]].face].internal = true;
      faces[stacked.face].internal = true;
    }
    if (next) under = { ...next, face: flats[shape.flats[next.face]].face };
    else under = null;
    parts.push(shape);
  });

  // Centred on its middle: the box round its corners, rims, domes and balls.
  const reach: Vec3[] = [...vertices];
  for (const { ball, dome } of parts) {
    if (ball) {
      const c = vertices[ball.centre];
      reach.push(add(c, [0, ball.r, 0]), add(c, [0, -ball.r, 0]));
    }
    if (dome) reach.push(add(vertices[dome.centre], [0, dome.r, 0]));
  }
  const ys = reach.map((p) => p[1]);
  const shift = (Math.min(...ys) + Math.max(...ys)) / 2;
  for (const p of vertices) p[1] -= shift;
  // Custom polygon origins are independent of the vertex array.
  for (const { frame } of flats) if (frame) frame.first[1] -= shift;
  for (const { side } of parts)
    if (side) {
      side.y0 -= shift;
      side.y1 -= shift;
    }

  const edges: Solid['edges'] = new Map();
  for (const [f, face] of faces.entries()) {
    const n = face.corners.length;
    for (let k = 0; k < (n === 2 ? 1 : n); k++) {
      const a = face.corners[k];
      const b = face.corners[(k + 1) % n];
      const key = edgeKey(a, b);
      let edge = edges.get(key);
      if (!edge) {
        edge = { a, b, faces: [] };
        edges.set(key, edge);
      }
      if (!face.internal) edge.faces.push(f);
    }
  }

  if (form[0].kind === 'surface')
    for (const join of panelJoins(edges, faces)) edges.delete(join);
  const markable: Solid['markable'] = new Map();
  for (const [part, shape] of parts.entries()) {
    if (shape.side || shape.dome || shape.ball) continue;
    for (const [a, b] of shape.edges) {
      const key = edgeKey(shape.corners[a], shape.corners[b]);
      if (edges.has(key) && !markable.has(key))
        markable.set(key, { edge: [a, b], part });
    }
  }

  const corners: Solid['corners'] = [];
  const base = form[0];
  const net = base.kind === 'surface' ? base.net : undefined;
  const origins =
    base.kind === 'surface' && net?.showLabels && net.labels
      ? netOrigins(base.faces, net.faces)
      : null;
  const named = new Set<number>();
  let letter = 0;
  for (const [part, shape] of parts.entries()) {
    // A cone's apex, its only corner, takes no letter.
    if (shape.kind === 'cone') continue;
    const pyramid =
      shape.kind === 'pyramid' ||
      shape.kind === 'rectangularPyramid' ||
      shape.kind === 'triangularPyramid';
    shape.corners.forEach((vertex, corner) => {
      if (named.has(vertex)) return;
      named.add(vertex);
      const text =
        shape.kind === 'sphere'
          ? 'O'
          : pyramid && corner === shape.corners.length - 1
            ? 'V'
            : (LETTERS[letter++] ?? '');
      const original = origins && net?.labels?.[origins[corner]];
      corners.push({ letter: original ?? text, ref: { corner, part }, vertex });
    });
  }

  return {
    corners,
    discarded,
    edges,
    faces,
    flats,
    markable,
    parts,
    smooth,
    vertices,
  };
}

// ---------------------------------------------------------------- points

/** A flat face by its ref. */
export const flatOf = (solid: Solid, { face, part }: FaceRef) => {
  const index = solid.parts[part]?.flats[face];
  return index === undefined ? null : solid.flats[index];
};

/** A flat's plane: a point on it and its outward normal. */
export const planeOf = (solid: Solid, flat: Flat) => ({
  normal: solid.faces[flat.face].normal,
  point: solid.vertices[flat.centre],
});

// A custom polygon need not be a parallelogram. Its unit box uses the
// first edge for U and the in-plane perpendicular towards the centre for V.
function surfaceFrame(ps: Vec3[], centre: Vec3) {
  const a = ps[0];
  const x = unit(sub(ps[1], a));
  const y = unit(cross(cross(x, sub(ps[2], a)), x));
  const us = ps.map((p) => dot(x, sub(p, a)));
  const lo = Math.min(...us);
  const width = Math.max(...us) - lo;
  const height = Math.max(...ps.map((p) => dot(y, sub(p, a))));
  const first = add(a, mul(x, lo));
  const d = sub(centre, first);
  return {
    centre: { u: dot(d, x) / width, v: dot(d, y) / height },
    first,
    u: mul(x, width),
    v: mul(y, height),
  };
}

function contains(solid: Solid, flat: Flat, p: Vec3) {
  if (!flat.frame) return true;
  const normal = cross(flat.frame.u, flat.frame.v);
  return flat.corners.every((id, i) => {
    const a = solid.vertices[id];
    const b = solid.vertices[flat.corners[(i + 1) % flat.corners.length]];
    return dot(cross(sub(b, a), sub(p, a)), normal) >= -SLACK;
  });
}

/** A polygon's two sides from its first corner, which its places are shares of. */
function sides(solid: Solid, flat: Flat) {
  if (flat.frame) return flat.frame;
  const c = flat.corners.map((id) => solid.vertices[id]);
  const [last] = c.slice(-1);
  return { first: c[0], u: sub(c[1], c[0]), v: sub(last, c[0]) };
}

/** How far past its face's edge a place still counts as on it. */
const SLACK = 1e-6;

/** Whether a place lies on its face: a disc's within its rim, a triangle's
 * within its three sides, a parallelogram's within its four. */
function inside(flat: Flat, u: number, v: number) {
  if (flat.radius !== null) return u * u + v * v <= 1 + SLACK;
  if (u < -SLACK || v < -SLACK) return false;
  return flat.corners.length === 3
    ? u + v <= 1 + SLACK
    : u <= 1 + SLACK && v <= 1 + SLACK;
}

/** A place on a flat face as a point, or null off it. */
export function onFlat(solid: Solid, flat: Flat, u: number, v: number) {
  if (!inside(flat, u, v)) return null;
  if (flat.radius !== null)
    return add(solid.vertices[flat.centre], [
      u * flat.radius,
      0,
      v * flat.radius,
    ]);
  const side = sides(solid, flat);
  const point = add(side.first, add(mul(side.u, u), mul(side.v, v)));
  return contains(solid, flat, point) ? point : null;
}

/** A point on a flat face's plane as its place there, or null off the face;
 * one a hair past an edge is put back on it, as a stored place must be. */
export function placeOn(solid: Solid, flat: Flat, p: Vec3) {
  const { normal, point } = planeOf(solid, flat);
  if (Math.abs(dot(sub(p, point), normal)) > EPS) return null;
  let u: number;
  let v: number;
  if (flat.radius === null) {
    const side = sides(solid, flat);
    const d = sub(p, side.first);
    const [uu, uv, vv] = [
      dot(side.u, side.u),
      dot(side.u, side.v),
      dot(side.v, side.v),
    ];
    const det = uu * vv - uv * uv || 1;
    const [du, dv] = [dot(d, side.u), dot(d, side.v)];
    [u, v] = [(du * vv - dv * uv) / det, (dv * uu - du * uv) / det];
  } else {
    const d = sub(p, solid.vertices[flat.centre]);
    [u, v] = [d[0] / flat.radius, d[2] / flat.radius];
  }
  if (!inside(flat, u, v) || !contains(solid, flat, p)) return null;
  const least = flat.radius === null ? 0 : -1;
  const kept = (share: number) => Math.max(least, Math.min(1, share));
  return { u: kept(u), v: kept(v) };
}

/** A flat face's centre as a place there. */
export const centreOf = (flat: Flat) =>
  flat.frame
    ? flat.frame.centre
    : flat.radius === null
      ? flat.corners.length === 3
        ? { u: 1 / 3, v: 1 / 3 }
        : { u: 0.5, v: 0.5 }
      : { u: 0, v: 0 };

// Segment dependencies need not be stored in creation order. Each pass must
// settle at least one more line. Missing sources and cycles stay undefined.
export function withSegments(base: Solid, marks: readonly PlacedMark[]): Solid {
  const lines = marks.filter((m) => m.type === 'segment');
  if (!lines.length && !base.segments) return base;
  const segments = new Map<string, [Vec3, Vec3]>();
  const solid = { ...base, segments };
  let before: number;
  do {
    before = segments.size;
    for (const line of lines) {
      if (segments.has(line.id)) continue;
      const a = pointOf(solid, line.from),
        b = pointOf(solid, line.to);
      if (a && b && !samePlace(a, b)) segments.set(line.id, [a, b]);
    }
  } while (segments.size > before && segments.size < lines.length);
  return solid;
}

function intersection([a, b]: [Vec3, Vec3], [c, d]: [Vec3, Vec3]) {
  const u = sub(b, a),
    v = sub(d, c),
    n = cross(u, v),
    den = dot(n, n);
  if (den <= 1e-18 * dot(u, u) * dot(v, v)) return null;
  const t = dot(cross(sub(c, a), v), n) / den,
    s = dot(cross(sub(c, a), u), n) / den;
  if (t < -1e-9 || t > 1 + 1e-9 || s < -1e-9 || s > 1 + 1e-9) return null;
  const p = lerp(a, b, t);
  return samePlace(p, lerp(c, d, s)) ? p : null;
}

/** A stored point in the solid, or null where its part has no such place. */
export function pointOf(solid: Solid, ref: PointRef): Vec3 | null {
  const part = solid.parts[ref.part];
  if (!part) return null;
  if ('corner' in ref) {
    const vertex = part.corners[ref.corner];
    return vertex === undefined ? null : solid.vertices[vertex];
  }
  if ('edge' in ref) {
    const [a, b] = ref.edge;
    if (!part.edges.some(([p, q]) => edgeKey(p, q) === edgeKey(a, b)))
      return null;
    return lerp(
      solid.vertices[part.corners[a]],
      solid.vertices[part.corners[b]],
      ref.t
    );
  }
  if ('segment' in ref) {
    const line = solid.segments?.get(ref.segment);
    if (!line) return null;
    const [a, b] = line;
    if ('t' in ref) return lerp(a, b, ref.t);
    if ('other' in ref) {
      const other = solid.segments?.get(ref.other);
      return other ? intersection(line, other) : null;
    }
    const plane = flatOf(solid, { face: ref.plane, part: ref.part });
    if (!plane) return null;
    const { normal, point } = planeOf(solid, plane);
    const dir = sub(b, a),
      den = dot(dir, normal);
    if (Math.abs(den) <= 1e-9 * length3(dir)) return null;
    const hit = lerp(a, b, dot(sub(point, a), normal) / den);
    // Bound successive extensions, including nearly parallel lines.
    return length3(hit) <= 1e4 * Math.max(...solid.vertices.map(length3))
      ? hit
      : null;
  }
  const flat = flatOf(solid, ref);
  return flat ? onFlat(solid, flat, ref.u, ref.v) : null;
}

/** Where a point lies: the flat faces it is on, and the straight line up a
 * round side through it (by its angle; at a cone's apex every one). */
export function surfacesAt(solid: Solid, p: Vec3) {
  const flats: number[] = [];
  for (const [index, flat] of solid.flats.entries())
    if (placeOn(solid, flat, p)) flats.push(index);
  const sides: { angle: number | null; part: number }[] = [];
  for (const [part, { side }] of solid.parts.entries()) {
    if (!side || p[1] < side.y0 - EPS || p[1] > side.y1 + EPS) continue;
    const r =
      side.r0 + ((side.r1 - side.r0) * (p[1] - side.y0)) / (side.y1 - side.y0);
    if (Math.abs(Math.hypot(p[0], p[2]) - r) > EPS) continue;
    sides.push({ angle: r < EPS ? null : Math.atan2(p[2], p[0]), part });
  }
  return { flats, sides };
}

/** A round side's outward normal at an angle round it. */
export function sideNormal(
  { r0, r1, y0, y1 }: NonNullable<PartShape['side']>,
  angle: number
): Vec3 {
  const h = y1 - y0;
  return unit([h * Math.cos(angle), r0 - r1, h * Math.sin(angle)]);
}

/** Whether two flat faces are one surface: the same face, or faces of two
 * parts in one plane facing one way (stacked cuboids' sides). */
function oneSurface(solid: Solid, i: number, j: number) {
  if (i === j) return true;
  const [x, y] = [
    planeOf(solid, solid.flats[i]),
    planeOf(solid, solid.flats[j]),
  ];
  return (
    dot(x.normal, y.normal) > 1 - EPS &&
    Math.abs(dot(sub(y.point, x.point), x.normal)) < EPS
  );
}

/** The line two points share on the solid's surface: a flat face both lie on
 * (`a`'s faces), or the line up a round side both lie on; null for a line
 * through the inside. */
export function sharedSurface(solid: Solid, a: Vec3, b: Vec3) {
  const [at, to] = [surfacesAt(solid, a), surfacesAt(solid, b)];
  const flats = at.flats.filter((index) =>
    to.flats.some((other) => oneSurface(solid, index, other))
  );
  if (flats.length) return { flats, side: null };
  for (const one of at.sides)
    for (const other of to.sides) {
      if (one.part !== other.part) continue;
      const angle = one.angle ?? other.angle;
      if (
        angle !== null &&
        (one.angle === null ||
          other.angle === null ||
          Math.abs(Math.sin((one.angle - other.angle) / 2)) < EPS)
      )
        return { flats: [], side: { angle, part: one.part } };
    }
  return null;
}

/** The places along a line `runsInside` looks at, its ends left out. */
const INSIDE_STEPS = 8;

/** Whether a place is inside the whole: on a face two stacked parts share (a
 * stacked part always covers the whole face it stands on), or strictly inside
 * a part: a ball or dome by its radius, a round side by its true circle, a
 * polyhedron by its faces. */
function insideWhole(solid: Solid, p: Vec3) {
  if (
    solid.flats.some(
      (flat) => solid.faces[flat.face].internal && placeOn(solid, flat, p)
    )
  )
    return true;
  return solid.parts.some((part, index) => {
    const round = part.ball ?? part.dome;
    if (round) {
      const c = solid.vertices[round.centre];
      return (
        length3(sub(p, c)) < round.r - EPS && (!part.dome || p[1] > c[1] + EPS)
      );
    }
    const { side } = part;
    if (side) {
      if (p[1] <= side.y0 + EPS || p[1] >= side.y1 - EPS) return false;
      const r =
        side.r0 +
        ((side.r1 - side.r0) * (p[1] - side.y0)) / (side.y1 - side.y0);
      return Math.hypot(p[0], p[2]) < r - EPS;
    }
    return solid.faces.every(
      ({ corners, normal, part: of }) =>
        of !== index ||
        corners.length < 3 ||
        dot(sub(p, solid.vertices[corners[0]]), normal) < -EPS
    );
  });
}

/** Each solid's lines already looked at, by their ends: the answer is the
 * same at every turn, so a drag of the view works none out again. */
const INSIDE = new WeakMap<Solid, Map<string, boolean>>();

/** Whether a line between two places on the solid runs through its inside
 * (a pyramid's height, a cuboid's diagonal, a radius on the face a cone stands
 * on), not out through the air beside a stacked part: every place along it
 * inside the whole. */
export function runsInside(solid: Solid, a: Vec3, b: Vec3) {
  let seen = INSIDE.get(solid);
  if (!seen) {
    seen = new Map();
    INSIDE.set(solid, seen);
  }
  const key = [...a, ...b].join(' ');
  let inside = seen.get(key);
  if (inside === undefined) {
    inside = true;
    for (let i = 1; i < INSIDE_STEPS && inside; i++)
      inside = insideWhole(solid, lerp(a, b, i / INSIDE_STEPS));
    seen.set(key, inside);
  }
  return inside;
}
