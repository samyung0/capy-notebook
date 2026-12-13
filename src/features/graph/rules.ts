/* Points kept where they were caught (Epo 2026-12-06, P3–P5): on a side, a
 * line or a circle, at a crossing, where a tangent touches, as far as another
 * side is long, or turned as another angle is. A point's rule names what it
 * stands on; `settle` puts every ruled point back where its rule says after
 * anything moved, and the tools write what it returns, so stored coordinates
 * always agree with the rules. */
import { angleDegrees, arcSweep } from './measure';
import type { ConstructionRule, GraphElement, PointRule, Vec } from './model';

type Point = Extract<GraphElement, { type: 'point' }>;
/** Something a point can stand on, as straight pieces and circles: `t` runs
 * from `a` to `b` on a piece (within `lo`…`hi`) and in degrees round a
 * circle (within the arc's `start`, for `sweep` degrees, when it has one).
 * A polygon's piece is a `side`: its outline goes on round the next one. */
type Track =
  | {
      a: Vec;
      b: Vec;
      hi: number;
      kind: 'line';
      lo: number;
      offset: number;
      side: boolean;
    }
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
        side: false,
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
        : [{ a, b, hi: 1, kind: 'line', lo: 0, offset: i, side: true }];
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

/** Degrees round a circle kept within an arc's sweep: past it, the end it is
 * nearer round the circle. */
function intoSpan(span: { start: number; sweep: number }, degrees: number) {
  if (withinSpan(span, degrees)) return degrees;
  const end = span.start + span.sweep;
  return turnOf(span.start - degrees) <= turnOf(degrees - end)
    ? span.start
    : end;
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

/** How far `p` is from a track: within a piece's ends, an arc's sweep. */
export const gapTo = (track: Track, p: Vec) => nearestOnTrack(track, p).d;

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

/** Where `t` is on `element`: on an arc within its sweep, which its ends
 * may have narrowed since. */
export function pointOn(
  element: GraphElement,
  t: number,
  at: ReadonlyMap<string, Vec>
): Vec | null {
  const tracks = tracksOf(element, at);
  if (!tracks.length) return null;
  const [first] = tracks;
  if (first.kind === 'circle')
    return onTrack(first, first.span ? intoSpan(first.span, t) : t);
  if (element.type !== 'polygon') return onTrack(first, t);
  // A polygon's side by its number; a side gone flat drops out of `tracks`.
  const sides = element.points.length;
  const side = ((Math.floor(t) % sides) + sides) % sides;
  const track = tracks.find(
    (each) => each.kind === 'line' && each.offset === side
  );
  return track ? onTrack(track, side + (t - Math.floor(t))) : null;
}

/** A place two tracks' lines and circles cross, and whether it is on both
 * as they are. */
type Crossing = { at: Vec; on: boolean };

const alongPiece = (track: Extract<Track, { kind: 'line' }>, t: number) =>
  t >= track.lo - 1e-9 && t <= track.hi + 1e-9;
const inSpan = (circle: Extract<Track, { kind: 'circle' }>, at: Vec) =>
  !circle.span ||
  withinSpan(
    circle.span,
    Math.atan2(at[1] - circle.c[1], at[0] - circle.c[0]) / DEGREE
  );

/** Where two tracks cross: on both, or past a piece's end or an arc's sweep
 * where their whole lines and circles would. Past a polygon's side is no
 * crossing of its own: its outline goes on round the next side. */
function crossTracks(p: Track, q: Track): Crossing[] {
  if (p.kind === 'circle' && q.kind === 'line') return crossTracks(q, p);
  const out: Crossing[] = [];
  const pastSide = (track: Track, on: boolean) =>
    !on && track.kind === 'line' && track.side;
  const add = (at: Vec, onP: boolean, onQ: boolean) => {
    if (!(pastSide(p, onP) || pastSide(q, onQ)))
      out.push({ at, on: onP && onQ });
  };
  if (p.kind === 'line' && q.kind === 'line') {
    const [r, s] = [
      [p.b[0] - p.a[0], p.b[1] - p.a[1]],
      [q.b[0] - q.a[0], q.b[1] - q.a[1]],
    ];
    const cross = r[0] * s[1] - r[1] * s[0];
    if (Math.abs(cross) < 1e-12) return out;
    const [wx, wy] = [q.a[0] - p.a[0], q.a[1] - p.a[1]];
    const t = (wx * s[1] - wy * s[0]) / cross;
    const u = (wx * r[1] - wy * r[0]) / cross;
    add(onTrack(p, t + p.offset), alongPiece(p, t), alongPiece(q, u));
  } else if (p.kind === 'line' && q.kind === 'circle') {
    const [dx, dy] = [p.b[0] - p.a[0], p.b[1] - p.a[1]];
    const [fx, fy] = [p.a[0] - q.c[0], p.a[1] - q.c[1]];
    const a = dx * dx + dy * dy;
    const b = 2 * (fx * dx + fy * dy);
    const c = fx * fx + fy * fy - q.r * q.r;
    const disc = b * b - 4 * a * c;
    if (disc < 0) return out;
    const root = Math.sqrt(disc);
    const roots = [(-b - root) / (2 * a), (-b + root) / (2 * a)];
    for (const t of root ? roots : roots.slice(1)) {
      const at = onTrack(p, t + p.offset);
      add(at, alongPiece(p, t), inSpan(q, at));
    }
  } else if (p.kind === 'circle' && q.kind === 'circle') {
    const [dx, dy] = [q.c[0] - p.c[0], q.c[1] - p.c[1]];
    const d = Math.hypot(dx, dy);
    if (!d || d > p.r + q.r || d < Math.abs(p.r - q.r)) return out;
    const along = (p.r * p.r - q.r * q.r + d * d) / (2 * d);
    const h = Math.sqrt(Math.max(0, p.r * p.r - along * along));
    const [mx, my] = [p.c[0] + (dx * along) / d, p.c[1] + (dy * along) / d];
    const both: Vec[] = [
      [mx - (dy * h) / d, my + (dx * h) / d],
      [mx + (dy * h) / d, my - (dx * h) / d],
    ];
    for (const at of h > 1e-12 ? both : both.slice(0, 1))
      add(at, inSpan(p, at), inSpan(q, at));
  }
  return out;
}

/** Where two elements cross, by their tracks (`tracksOf`), each place once:
 * a polygon's corner is two sides' end. */
export function crossings(
  first: readonly Track[],
  second: readonly Track[]
): Vec[] {
  const out: Vec[] = [];
  for (const p of first)
    for (const q of second)
      for (const { at, on } of crossTracks(p, q))
        if (on && !out.some((each) => same(roundVec(each), roundVec(at))))
          out.push(at);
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
  if (rule.kind === 'cross' || rule.kind === 'divide') return rule.of;
  if (rule.kind === 'touch') return [rule.of, rule.from];
  if (rule.kind === 'angle') return [rule.of, rule.at, rule.from];
  return [...rule.of, rule.from];
}

// Divide in the stated ratio without overflowing the sum of two large parts.
function share(m: number, n: number) {
  return m > n ? 1 / (1 + n / m) : m / n / (1 + m / n);
}

// A shape stores marks inside its reach. Shorten a direction along its
// line before storage, since clamping X and Y separately changes the slope.
function directionPoint(
  p: Vec,
  dx: number,
  dy: number,
  reach?: Vec
): Vec | null {
  const room = (position: number, step: number, edge: number) =>
    step === 0 ? 1 : (Math.sign(step) * edge - position) / step;
  const extent = (sign: number) =>
    reach
      ? Math.min(
          1,
          room(p[0], dx * sign, reach[0]),
          room(p[1], dy * sign, reach[1])
        )
      : 1;
  const forward = extent(1);
  const t = forward > 0 ? forward : -Math.max(0, extent(-1));
  return t === 0 ? null : [p[0] + dx * t, p[1] + dy * t];
}

/** A directed pair AB, plus either the ratio AX:XB or the point P to build
 * from. A bisector meets AB where AX:XB = PA:PB. A foot may be beyond AB. */
function constructionPoint(
  rule: ConstructionRule,
  at: ReadonlyMap<string, Vec>,
  reach?: Vec
): Vec | null {
  const a = at.get(rule.of[0]);
  const b = at.get(rule.of[1]);
  if (!a || !b || same(a, b)) return null;
  const dx = b[0] - a[0],
    dy = b[1] - a[1];
  const along = (t: number): Vec => [a[0] + dx * t, a[1] + dy * t];
  if (rule.kind === 'divide') return along(share(...rule.ratio));
  const p = at.get(rule.from);
  if (!p) return null;
  if (rule.kind === 'parallel') return directionPoint(p, dx, dy, reach);
  if (rule.kind === 'perpendicular') return directionPoint(p, -dy, dx, reach);
  const x = p[0] - a[0],
    y = p[1] - a[1];
  if (rule.kind === 'foot')
    return along((x * dx + y * dy) / (dx * dx + dy * dy));
  if (x * dy === y * dx) return null;
  return along(share(Math.hypot(x, y), Math.hypot(p[0] - b[0], p[1] - b[1])));
}

export const outsideReach = ([x, y]: Vec, [w, h]: Vec) =>
  Math.abs(x) > w || Math.abs(y) > h;

// The browser adds a line or segment with its new point. Check its rounded
// endpoint before committing the pair so an invalid choice writes nothing.
export function newConstructionPoint(
  rule: ConstructionRule,
  at: ReadonlyMap<string, Vec>,
  reach?: Vec
): Vec | null {
  const target = constructionPoint(rule, at, reach);
  if (!target) return null;
  const coords = roundVec(target);
  if (!coords.every(Number.isFinite)) return null;
  if (rule.kind === 'foot' && reach && outsideReach(coords, reach)) return null;
  const from = rule.kind === 'divide' ? null : at.get(rule.from);
  return from && same(coords, from) ? null : coords;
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

/** Where a rule puts its point, which is `now` at: a crossing on the one
 * nearest it. Null while it can't (two lines parted, a point gone inside a
 * circle, its crossing gone past a piece's end), and the point stays where
 * it was. */
export function placeByRule(
  rule: PointRule,
  byId: ReadonlyMap<string, GraphElement>,
  at: ReadonlyMap<string, Vec>,
  now: Vec,
  reach?: Vec
): Vec | null {
  if (rule.kind === 'on') {
    const element = byId.get(rule.of);
    return element ? pointOn(element, rule.t, at) : null;
  }
  if (rule.kind === 'cross') {
    const [first, second] = rule.of.map((id) => byId.get(id));
    if (!(first && second)) return null;
    let best: Crossing | null = null;
    const gap = ([x, y]: Vec) => Math.hypot(x - now[0], y - now[1]);
    for (const p of tracksOf(first, at))
      for (const q of tracksOf(second, at))
        for (const each of crossTracks(p, q))
          if (!best || gap(each.at) < gap(best.at)) best = each;
    return best?.on ? best.at : null;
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
  if (rule.kind !== 'angle') return constructionPoint(rule, at, reach);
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
export function settle(elements: GraphElement[], reach?: Vec): GraphElement[] {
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
      const now = at.get(point.id);
      if (!(rule && now)) continue;
      const coords = placeByRule(rule, byId, at, now, reach);
      if (!coords) continue;
      const next = roundVec(coords);
      if (same(now, next)) continue;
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
    // Never on the vertex: a ten-thousandth off it at the least.
    if (vertex)
      next = {
        ...rule,
        far: Math.max(
          1e-4,
          round(Math.hypot(to[0] - vertex[0], to[1] - vertex[1]))
        ),
      };
  }
  const coords = placeByRule(next, byId, at, point.coords);
  return {
    ...point,
    coords: coords ? roundVec(coords) : point.coords,
    rule: next,
  };
}

/** Only a free point or a rule with a draggable parameter can move. */
export const movable = (point: Point) =>
  !point.rule ||
  point.rule.kind === 'on' ||
  point.rule.kind === 'equal' ||
  point.rule.kind === 'angle';
