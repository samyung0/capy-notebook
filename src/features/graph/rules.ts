/* Points kept where they were caught (Epo 2026-12-06, P3–P5): on a side, a
 * line or a circle, at a crossing, where a tangent touches, as far as another
 * side is long, or turned as another angle is. A point's rule names what it
 * stands on; `settle` puts every ruled point back where its rule says after
 * anything moved, and the tools write what it returns, so stored coordinates
 * always agree with the rules. */
import { angleDegrees, arcSweep } from './measure';
import type { GraphElement, PointRule, Vec } from './model';

type Point = Extract<GraphElement, { type: 'point' }>;
/** Something a point can stand on, as straight pieces and circles: `t` runs
 * from `a` to `b` on a piece (within `lo`…`hi`) and in degrees round a
 * circle (within the arc's `start`, for `sweep` degrees, when it has one). */
type Track =
  | { a: Vec; b: Vec; hi: number; kind: 'line'; lo: number; offset: number }
  | {
      c: Vec;
      kind: 'circle';
      r: number;
      span: { start: number; sweep: number } | null;
    };

const DEGREE = Math.PI / 180;
/** To a ten-thousandth, as an arc's end is (E1): no long tails in a row. */
const round = (value: number) => Math.round(value * 1e4) / 1e4 || 0;
const roundVec = ([x, y]: Vec): Vec => [round(x), round(y)];
const same = (a: Vec, b: Vec) =>
  Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;
/** Degrees kept within 0 … 360. */
const turnOf = (degrees: number) => ((degrees % 360) + 360) % 360;

/** The kinds a point stands on. */
export const isTrack = (element: GraphElement | undefined) =>
  element?.type === 'segment' ||
  element?.type === 'line' ||
  element?.type === 'polygon' ||
  element?.type === 'circle' ||
  element?.type === 'arc' ||
  element?.type === 'sector';

/** An element's straight pieces and circles, where its points are now. */
export function tracksOf(
  element: GraphElement,
  at: ReadonlyMap<string, Vec>
): Track[] {
  const point = (id: string) => at.get(id);
  if (element.type === 'segment' || element.type === 'line') {
    const [a, b] = element.points.map(point);
    if (!(a && b) || same(a, b)) return [];
    const unbounded = element.type === 'line';
    return [
      {
        a,
        b,
        hi: unbounded ? Number.POSITIVE_INFINITY : 1,
        kind: 'line',
        lo: unbounded ? Number.NEGATIVE_INFINITY : 0,
        offset: 0,
      },
    ];
  }
  if (element.type === 'polygon') {
    const corners = element.points.map(point);
    if (!corners.every(Boolean)) return [];
    const c = corners as Vec[];
    return c.flatMap((a, i): Track[] => {
      const b = c[(i + 1) % c.length];
      return same(a, b)
        ? []
        : [{ a, b, hi: 1, kind: 'line', lo: 0, offset: i }];
    });
  }
  if (element.type === 'circle') {
    const c = point(element.center);
    return c && element.radius > 0
      ? [{ c, kind: 'circle', r: element.radius, span: null }]
      : [];
  }
  if (element.type === 'arc' || element.type === 'sector') {
    const [c, from, to] = [element.center, ...element.points].map(point);
    if (!(c && from && to)) return [];
    const { end, r, start } = arcSweep(c, from, to, element.clockwise);
    return r > 0
      ? [
          {
            c,
            kind: 'circle',
            r,
            span: { start: start / DEGREE, sweep: (end - start) / DEGREE },
          },
        ]
      : [];
  }
  return [];
}

/** The point at `t` on a track. */
function onTrack(track: Track, t: number): Vec {
  if (track.kind === 'line') {
    const share = t - track.offset;
    return [
      track.a[0] + (track.b[0] - track.a[0]) * share,
      track.a[1] + (track.b[1] - track.a[1]) * share,
    ];
  }
  return [
    track.c[0] + track.r * Math.cos(t * DEGREE),
    track.c[1] + track.r * Math.sin(t * DEGREE),
  ];
}

/** Whether degrees round a circle fall within an arc's sweep. */
function withinSpan(span: { start: number; sweep: number }, degrees: number) {
  return turnOf(degrees - span.start) <= span.sweep + 1e-9;
}

/** The place on a track nearest `p`, and how far `p` is from it. */
function nearestOnTrack(track: Track, p: Vec): { d: number; t: number } {
  if (track.kind === 'line') {
    const [dx, dy] = [track.b[0] - track.a[0], track.b[1] - track.a[1]];
    const share = Math.max(
      track.lo,
      Math.min(
        track.hi,
        ((p[0] - track.a[0]) * dx + (p[1] - track.a[1]) * dy) /
          (dx * dx + dy * dy)
      )
    );
    const t = share + track.offset;
    const q = onTrack(track, t);
    return { d: Math.hypot(q[0] - p[0], q[1] - p[1]), t };
  }
  let t = turnOf(Math.atan2(p[1] - track.c[1], p[0] - track.c[0]) / DEGREE);
  // Past an arc's ends, its nearer end.
  if (track.span && !withinSpan(track.span, t)) {
    const { start, sweep } = track.span;
    const [first, last] = [start, start + sweep].map((each) =>
      onTrack(track, each)
    );
    t = turnOf(
      Math.hypot(first[0] - p[0], first[1] - p[1]) <=
        Math.hypot(last[0] - p[0], last[1] - p[1])
        ? start
        : start + sweep
    );
  }
  const q = onTrack(track, t);
  return { d: Math.hypot(q[0] - p[0], q[1] - p[1]), t };
}

/** The place on `element` nearest `p` (`t` as an `on` rule holds it), or null
 * for one with nothing to stand on. */
export function nearestOn(
  element: GraphElement,
  p: Vec,
  at: ReadonlyMap<string, Vec>
): { coords: Vec; d: number; t: number } | null {
  let best: { coords: Vec; d: number; t: number } | null = null;
  for (const track of tracksOf(element, at)) {
    const { d, t } = nearestOnTrack(track, p);
    if (!best || d < best.d) best = { coords: onTrack(track, t), d, t };
  }
  return best;
}

/** Where `t` is on `element`. */
export function pointOn(
  element: GraphElement,
  t: number,
  at: ReadonlyMap<string, Vec>
): Vec | null {
  const tracks = tracksOf(element, at);
  if (!tracks.length) return null;
  const [first] = tracks;
  if (first.kind === 'circle') return onTrack(first, t);
  if (element.type !== 'polygon') return onTrack(first, t);
  // A polygon's side by its number; a side gone flat drops out of `tracks`.
  const sides = element.points.length;
  const side = ((Math.floor(t) % sides) + sides) % sides;
  const track = tracks.find(
    (each) => each.kind === 'line' && each.offset === side
  );
  return track ? onTrack(track, side + (t - Math.floor(t))) : null;
}

/** Where two tracks cross, in a fixed order: along the first piece, or round
 * the first circle. */
function crossTracks(p: Track, q: Track): Vec[] {
  if (p.kind === 'line' && q.kind === 'line') {
    const [r, s] = [
      [p.b[0] - p.a[0], p.b[1] - p.a[1]],
      [q.b[0] - q.a[0], q.b[1] - q.a[1]],
    ];
    const cross = r[0] * s[1] - r[1] * s[0];
    if (Math.abs(cross) < 1e-12) return [];
    const [wx, wy] = [q.a[0] - p.a[0], q.a[1] - p.a[1]];
    const t = (wx * s[1] - wy * s[0]) / cross;
    const u = (wx * r[1] - wy * r[0]) / cross;
    const eps = 1e-9;
    return t >= p.lo - eps &&
      t <= p.hi + eps &&
      u >= q.lo - eps &&
      u <= q.hi + eps
      ? [onTrack(p, t + p.offset)]
      : [];
  }
  if (p.kind === 'circle' && q.kind === 'line')
    return crossTracks(q, p).reverse();
  if (p.kind === 'line' && q.kind === 'circle') {
    const [dx, dy] = [p.b[0] - p.a[0], p.b[1] - p.a[1]];
    const [fx, fy] = [p.a[0] - q.c[0], p.a[1] - q.c[1]];
    const a = dx * dx + dy * dy;
    const b = 2 * (fx * dx + fy * dy);
    const c = fx * fx + fy * fy - q.r * q.r;
    const disc = b * b - 4 * a * c;
    if (disc < 0) return [];
    const root = Math.sqrt(disc);
    return [(-b - root) / (2 * a), (-b + root) / (2 * a)]
      .filter((t, i, all) => (i === 0 || t !== all[0]) && t >= p.lo - 1e-9)
      .filter((t) => t <= p.hi + 1e-9)
      .map((t) => onTrack(p, t + p.offset))
      .filter(
        (xy) =>
          !q.span ||
          withinSpan(
            q.span,
            Math.atan2(xy[1] - q.c[1], xy[0] - q.c[0]) / DEGREE
          )
      );
  }
  if (p.kind !== 'circle' || q.kind !== 'circle') return [];
  const [dx, dy] = [q.c[0] - p.c[0], q.c[1] - p.c[1]];
  const d = Math.hypot(dx, dy);
  if (!d || d > p.r + q.r || d < Math.abs(p.r - q.r)) return [];
  const along = (p.r * p.r - q.r * q.r + d * d) / (2 * d);
  const h = Math.sqrt(Math.max(0, p.r * p.r - along * along));
  const [mx, my] = [p.c[0] + (dx * along) / d, p.c[1] + (dy * along) / d];
  const both: Vec[] = [
    [mx - (dy * h) / d, my + (dx * h) / d],
    [mx + (dy * h) / d, my - (dx * h) / d],
  ];
  return both
    .filter((_, i) => i === 0 || h > 1e-12)
    .filter((xy) =>
      [p, q].every(
        (circle) =>
          !circle.span ||
          withinSpan(
            circle.span,
            Math.atan2(xy[1] - circle.c[1], xy[0] - circle.c[0]) / DEGREE
          )
      )
    );
}

/** Where two elements cross, in a fixed order a `cross` rule's `pick`
 * counts in. */
export function crossings(
  first: GraphElement,
  second: GraphElement,
  at: ReadonlyMap<string, Vec>
): Vec[] {
  const out: Vec[] = [];
  // A polygon's corner is two sides' end: one crossing there.
  for (const p of tracksOf(first, at))
    for (const q of tracksOf(second, at))
      for (const xy of crossTracks(p, q))
        if (!out.some((each) => same(roundVec(each), roundVec(xy))))
          out.push(xy);
  return out;
}

/** Where the two tangents from `from` touch a circle (counterclockwise one
 * first); none from inside it. */
export function touchPoints(
  circle: GraphElement,
  from: Vec,
  at: ReadonlyMap<string, Vec>
): Vec[] {
  const [track] = tracksOf(circle, at);
  if (track?.kind !== 'circle') return [];
  const [dx, dy] = [from[0] - track.c[0], from[1] - track.c[1]];
  const d = Math.hypot(dx, dy);
  if (d <= track.r) return [];
  const toward = Math.atan2(dy, dx);
  const spread = Math.acos(track.r / d);
  return [toward + spread, toward - spread].map((turn) => [
    track.c[0] + track.r * Math.cos(turn),
    track.c[1] + track.r * Math.sin(turn),
  ]);
}

/** The ids a rule stands on. */
export function ruleRefs(rule: PointRule): string[] {
  if (rule.kind === 'on') return [rule.of];
  if (rule.kind === 'cross') return rule.of;
  if (rule.kind === 'touch') return [rule.of, rule.from];
  if (rule.kind === 'equal') return [...rule.of, rule.from];
  return [rule.of, rule.at, rule.from];
}

/** The size in degrees of angle mark `angle`. */
function angleSize(
  angle: GraphElement | undefined,
  at: ReadonlyMap<string, Vec>
) {
  if (angle?.type !== 'angle') return null;
  const [a, v, b] = angle.points.map((id) => at.get(id));
  return a && v && b ? angleDegrees(a, v, b, angle.reflex) : null;
}

/** Where a rule puts its point; null while it can't (two lines parted, a
 * point gone inside a circle), and the point stays where it was. */
export function placeByRule(
  rule: PointRule,
  byId: ReadonlyMap<string, GraphElement>,
  at: ReadonlyMap<string, Vec>
): Vec | null {
  if (rule.kind === 'on') {
    const element = byId.get(rule.of);
    return element ? pointOn(element, rule.t, at) : null;
  }
  if (rule.kind === 'cross') {
    const [first, second] = rule.of.map((id) => byId.get(id));
    return first && second
      ? (crossings(first, second, at)[rule.pick] ?? null)
      : null;
  }
  if (rule.kind === 'touch') {
    const [circle, from] = [byId.get(rule.of), at.get(rule.from)];
    return circle && from
      ? (touchPoints(circle, from, at)[rule.pick] ?? null)
      : null;
  }
  if (rule.kind === 'equal') {
    const [a, b, from] = [...rule.of, rule.from].map((id) => at.get(id));
    if (!(a && b && from)) return null;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    return [
      from[0] + length * Math.cos(rule.turn * DEGREE),
      from[1] + length * Math.sin(rule.turn * DEGREE),
    ];
  }
  const [vertex, from] = [at.get(rule.at), at.get(rule.from)];
  const size = angleSize(byId.get(rule.of), at);
  if (!(vertex && from && size !== null) || same(vertex, from)) return null;
  const turn =
    Math.atan2(from[1] - vertex[1], from[0] - vertex[0]) +
    (rule.clockwise ? -size : size) * DEGREE;
  return [
    vertex[0] + rule.far * Math.cos(turn),
    vertex[1] + rule.far * Math.sin(turn),
  ];
}

/** Every ruled point where its rule puts it, again until nothing moves (a
 * point on a side whose corner is itself ruled follows that corner). A rule
 * whose element or point is gone is dropped and its point stays where it is,
 * free. The same array when nothing changed. */
export function settle(elements: GraphElement[]): GraphElement[] {
  const ruled = elements.filter(
    (element): element is Point => element.type === 'point' && !!element.rule
  );
  if (!ruled.length) return elements;
  const byId = new Map(elements.map((element) => [element.id, element]));
  const at = new Map<string, Vec>();
  for (const element of elements)
    if (element.type === 'point') at.set(element.id, element.coords);
  const out = new Map<string, Point>();
  for (const point of ruled)
    if (point.rule && !ruleRefs(point.rule).every((id) => byId.has(id))) {
      const { rule: _, ...free } = point;
      out.set(point.id, free);
    }
  for (let pass = 0; pass <= ruled.length; pass++) {
    let moving = false;
    for (const point of ruled) {
      const rule = (out.get(point.id) ?? point).rule;
      if (!rule) continue;
      const coords = placeByRule(rule, byId, at);
      if (!coords) continue;
      const next = roundVec(coords);
      const now = at.get(point.id);
      if (now && same(now, next)) continue;
      at.set(point.id, next);
      const moved = { ...(out.get(point.id) ?? point), coords: next };
      out.set(point.id, moved);
      byId.set(point.id, moved);
      moving = true;
    }
    if (!moving) break;
  }
  return out.size
    ? elements.map((element) => out.get(element.id) ?? element)
    : elements;
}

/** A ruled point dragged towards `to`: along what it stands on, round the
 * point it keeps its distance from, out along its angle's arm. A crossing or
 * a tangent's touching point has nowhere to go and stays. */
export function slid(
  point: Point,
  to: Vec,
  elements: readonly GraphElement[]
): Point {
  const { rule } = point;
  if (!rule) return { ...point, coords: to };
  const byId = new Map(elements.map((element) => [element.id, element]));
  const at = new Map<string, Vec>();
  for (const element of elements)
    if (element.type === 'point') at.set(element.id, element.coords);
  let next: PointRule = rule;
  if (rule.kind === 'on') {
    const element = byId.get(rule.of);
    const near = element && nearestOn(element, to, at);
    if (near) next = { ...rule, t: round(near.t) };
  } else if (rule.kind === 'equal') {
    const from = at.get(rule.from);
    if (from)
      next = {
        ...rule,
        turn: round(
          turnOf(Math.atan2(to[1] - from[1], to[0] - from[0]) / DEGREE)
        ),
      };
  } else if (rule.kind === 'angle') {
    const vertex = at.get(rule.at);
    if (vertex)
      next = {
        ...rule,
        far: round(
          Math.max(1e-6, Math.hypot(to[0] - vertex[0], to[1] - vertex[1]))
        ),
      };
  }
  const coords = placeByRule(next, byId, at);
  return {
    ...point,
    coords: coords ? roundVec(coords) : point.coords,
    rule: next,
  };
}

/** Whether a dragged point can move at all: a crossing or touching point is
 * where its lines put it. */
export const movable = (point: Point) =>
  !(point.rule?.kind === 'cross' || point.rule?.kind === 'touch');
