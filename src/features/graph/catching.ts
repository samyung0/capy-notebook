/* Catching while a point is placed (Epo 2026-12-06, board 11): one catch at a
 * time, a point or crossing first (a side's middle and a tangent's touching
 * point count as points), then a side or circle, then an angle, a parallel or
 * perpendicular, an equal length or angle, or lining up with a point. What it
 * catches on a side, at a crossing or touching point, or at an equal length
 * or angle comes with the rule that keeps it there (rules.ts); an angle step,
 * a parallel and lining up only place. Alt catches nothing. */
import { m } from '@/i18n';
import { angleDegrees } from './measure';
import type { GraphElement, PointRule, Vec } from './model';
import { crossings, isTrack, nearestOn, touchPoints, tracksOf } from './rules';
import { toPlane, toScreen, type View } from './view';

type Point = Extract<GraphElement, { type: 'point' }>;

/** How near, on screen, each kind catches. */
const POINT_REACH = 11;
const TRACK_REACH = 8;
const TURN_REACH = 6;
/** The angle reading's steps (P1). */
export const TURN_STEP = 15;
const DEGREE = Math.PI / 180;

/** What the overlay draws for a catch: the angle reading at a corner (from
 * `start` radians turning `sweep`, a right-angle square at 90°), an element
 * lit, a dotted line to a point lined up with, or a tangent's right angle. */
export type Guide =
  | {
      degrees: number;
      kind: 'turn';
      right: boolean;
      start: number;
      sweep: number;
      typed: string | null;
      vertex: Vec;
    }
  | { id: string; kind: 'lit' }
  | { from: Vec; kind: 'dotted'; to: Vec }
  | { at: Vec; kind: 'square'; toward: [Vec, Vec] };

export type Caught = {
  coords: Vec;
  guides: Guide[];
  /** An existing point it lands on (S1). */
  point: Point | null;
  rule: PointRule | null;
  tag: string | null;
};

export type CatchContext = {
  /** The marks to catch on, the shape's outline (N1) included. */
  elements: readonly GraphElement[];
  /** Points placed by the tool and not written yet. */
  fresh: readonly Point[];
  view: View;
  /** Where it lands with nothing caught: the grid, or where it is. */
  base(px: Vec): Vec;
  /** The point the new one follows (a side's first end, the polygon's last
   * corner, a circle's centre), for angles, parallels, lengths, tangents. */
  from: Point | null;
  /** The polygon's side before, by its far end: the angle is read from it. */
  before: Vec | null;
  /** An arc's or sector's centre and start: its sweep is read instead. */
  arc: { centre: Vec; start: Vec } | null;
  /** Elements not to catch on: what the dragged point is part of. */
  exclude: ReadonlySet<string>;
  /** A number typed for the angle (P1), not yet entered. */
  typed: string | null;
  /** Alt held: nothing caught. */
  free: boolean;
};

const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1]];
const dist = (a: Vec, b: Vec) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const same = (a: Vec, b: Vec) => dist(a, b) < 1e-7;
const turnOf = (degrees: number) => ((degrees % 360) + 360) % 360;

/** The names a tag gives an element: a side's two points ("AB"). */
function nameOf(
  element: GraphElement,
  names: ReadonlyMap<string, string>,
  side = 0
): string {
  if (element.type === 'segment' || element.type === 'line')
    return element.points.map((id) => names.get(id) ?? '').join('');
  if (element.type === 'polygon') {
    const n = element.points.length;
    return [element.points[side % n], element.points[(side + 1) % n]]
      .map((id) => names.get(id) ?? '')
      .join('');
  }
  return '';
}

/** The straight pieces a point can line up with in direction, by the ids of
 * their ends, with the element they belong to. */
function piecesOf(
  elements: readonly GraphElement[],
  exclude: ReadonlySet<string>
) {
  const out: { a: string; b: string; element: GraphElement; side: number }[] =
    [];
  for (const element of elements) {
    if (exclude.has(element.id)) continue;
    if (element.type === 'segment' || element.type === 'line')
      out.push({
        a: element.points[0],
        b: element.points[1],
        element,
        side: 0,
      });
    else if (element.type === 'polygon')
      for (const [i, a] of element.points.entries())
        out.push({
          a,
          b: element.points[(i + 1) % element.points.length],
          element,
          side: i,
        });
  }
  return out;
}

/** Where the next point lands and what holds it there. */
export function catchAt(px: Vec, context: CatchContext): Caught {
  const { arc, elements, fresh, from, view } = context;
  const plane = (screen: Vec) => toPlane(view, screen);
  const screen = (at: Vec) => toScreen(view, at);
  const all = [...elements, ...fresh];
  const at = new Map<string, Vec>();
  const names = new Map<string, string>();
  for (const element of all)
    if (element.type === 'point') {
      at.set(element.id, element.coords);
      if (element.name) names.set(element.id, element.name);
    }
  const loose: Caught = {
    coords: context.base(px),
    guides: [],
    point: null,
    rule: null,
    tag: null,
  };
  if (context.free) return loose;

  // A point already there (S1).
  let nearest: Point | null = null;
  let reach = POINT_REACH;
  for (const element of all) {
    if (element.type !== 'point' || element.hidden) continue;
    const d = dist(screen(element.coords), px);
    if (d <= reach) {
      reach = d;
      nearest = element;
    }
  }
  if (nearest) return { ...loose, coords: nearest.coords, point: nearest };

  const tracks = elements.filter(
    (element) => isTrack(element) && !context.exclude.has(element.id)
  );
  const reading = turnGuide(px, context, at);
  // The reading shows wherever the point lands, caught or not.
  const withReading = (caught: Caught): Caught => {
    if (!reading || caught.guides.some(({ kind }) => kind === 'turn'))
      return caught;
    const turn = turnGuide(screen(caught.coords), context, at);
    return turn
      ? { ...caught, guides: [turn.guide, ...caught.guides] }
      : caught;
  };
  const points = [...at.values()];
  const taken = (xy: Vec) => points.some((point) => same(point, xy));

  // Point-like catches: a side's middle, a crossing, a tangent's touch.
  type Candidate = { caught: Caught; d: number };
  let best: Candidate | null = null;
  const offer = (coords: Vec, d: number, caught: Omit<Caught, 'coords'>) => {
    if (!best || d < best.d) best = { caught: { ...caught, coords }, d };
  };
  for (const element of tracks) {
    if (element.type !== 'segment' && element.type !== 'polygon') continue;
    const sides =
      element.type === 'segment' ? [0] : element.points.map((_, i) => i);
    for (const side of sides) {
      const ids =
        element.type === 'segment'
          ? element.points
          : [
              element.points[side],
              element.points[(side + 1) % element.points.length],
            ];
      const [a, b] = ids.map((id) => at.get(id));
      if (!(a && b)) continue;
      const mid: Vec = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const d = dist(screen(mid), px);
      if (d <= POINT_REACH && !taken(mid))
        offer(mid, d, {
          guides: [],
          point: null,
          rule: { kind: 'on', of: element.id, t: side + 0.5 },
          tag: m.drawing_board_catch_midpoint({
            name: nameOf(element, names, side),
          }),
        });
    }
  }
  for (let i = 0; i < tracks.length; i++)
    for (let j = i + 1; j < tracks.length; j++) {
      const list = crossings(tracks[i], tracks[j], at);
      list.forEach((xy, pick) => {
        const d = dist(screen(xy), px);
        if (d <= POINT_REACH && !taken(xy))
          offer(xy, d, {
            guides: [],
            point: null,
            rule: { kind: 'cross', of: [tracks[i].id, tracks[j].id], pick },
            tag: m.drawing_board_catch_crossing(),
          });
      });
    }
  if (from)
    for (const element of tracks) {
      if (element.type === 'segment' || element.type === 'line') continue;
      if (element.type === 'polygon') continue;
      const [track] = tracksOf(element, at);
      if (track?.kind !== 'circle') continue;
      touchPoints(element, from.coords, at).forEach((xy, pick) => {
        const d = dist(screen(xy), px);
        if (d <= POINT_REACH && !taken(xy))
          offer(xy, d, {
            guides: [
              { at: xy, kind: 'square', toward: [track.c, from.coords] },
              { id: element.id, kind: 'lit' },
            ],
            point: null,
            rule: { from: from.id, kind: 'touch', of: element.id, pick },
            tag: m.drawing_board_catch_tangent(),
          });
      });
    }
  if (best) return withReading((best as Candidate).caught);

  // On a side, a line or a circle (P3).
  for (const element of tracks) {
    const near = nearestOn(element, plane(px), at);
    if (!near) continue;
    const d = dist(screen(near.coords), px);
    if (d > TRACK_REACH) continue;
    const straight =
      element.type === 'segment' ||
      element.type === 'line' ||
      element.type === 'polygon';
    const side = element.type === 'polygon' ? Math.floor(near.t) : 0;
    offer(near.coords, d, {
      guides: [{ id: element.id, kind: 'lit' }],
      point: null,
      rule: { kind: 'on', of: element.id, t: near.t },
      tag: straight
        ? m.drawing_board_catch_on({ name: nameOf(element, names, side) })
        : m.drawing_board_catch_on_circle(),
    });
  }
  if (best) return withReading((best as Candidate).caught);

  // An angle step, a parallel or perpendicular, an equal length or angle,
  // lining up: the one needing the least move.
  const direction: Candidate[] = [];
  if (reading) {
    for (const option of reading.options) {
      const d = dist(screen(option.coords), px);
      if (d <= TURN_REACH || option.typed)
        direction.push({
          caught: {
            coords: option.coords,
            guides: [option.guide, ...option.guides],
            point: null,
            rule: option.rule,
            tag: option.tag,
          },
          d: option.typed ? -1 : d,
        });
    }
  }
  if (from && !arc) {
    const fromPx = screen(from.coords);
    const toward = sub(px, fromPx);
    const length = Math.hypot(...toward);
    if (length > POINT_REACH) {
      for (const piece of piecesOf(tracks, context.exclude)) {
        const [a, b] = [at.get(piece.a), at.get(piece.b)];
        if (!(a && b) || piece.a === from.id || piece.b === from.id) continue;
        const along = sub(screen(b), screen(a));
        const size = Math.hypot(...along);
        if (!size) continue;
        const unit: Vec = [along[0] / size, along[1] / size];
        const name = nameOf(piece.element, names, piece.side);
        for (const [axis, tag] of [
          [unit, m.drawing_board_catch_parallel({ name })],
          [
            [-unit[1], unit[0]] as Vec,
            m.drawing_board_catch_perpendicular({ name }),
          ],
        ] as const) {
          const dot = toward[0] * axis[0] + toward[1] * axis[1];
          const onto: Vec = [
            fromPx[0] + axis[0] * dot,
            fromPx[1] + axis[1] * dot,
          ];
          const d = dist(onto, px);
          if (d <= TURN_REACH)
            direction.push({
              caught: {
                coords: plane(onto),
                guides: [{ id: piece.element.id, kind: 'lit' }],
                point: null,
                rule: null,
                tag,
              },
              d,
            });
        }
        // As long as that side (P5).
        const want = dist(a, b);
        const there = plane(px);
        const now = dist(there, from.coords);
        if (now) {
          const coords: Vec = [
            from.coords[0] + ((there[0] - from.coords[0]) / now) * want,
            from.coords[1] + ((there[1] - from.coords[1]) / now) * want,
          ];
          const d = dist(screen(coords), px);
          if (d <= TURN_REACH)
            direction.push({
              caught: {
                coords,
                guides: [{ id: piece.element.id, kind: 'lit' }],
                point: null,
                rule: {
                  from: from.id,
                  kind: 'equal',
                  of: [piece.a, piece.b],
                  turn:
                    Math.round(
                      turnOf(
                        Math.atan2(
                          coords[1] - from.coords[1],
                          coords[0] - from.coords[0]
                        ) / DEGREE
                      ) * 1e4
                    ) / 1e4,
                },
                tag: m.drawing_board_catch_equal({ name }),
              },
              d,
            });
        }
      }
    }
  }
  // Straight above, below or level with a point (P2).
  for (const point of all) {
    if (point.type !== 'point' || point.hidden || point.id === from?.id)
      continue;
    const [x, y] = screen(point.coords);
    if (Math.abs(px[0] - x) <= TURN_REACH)
      direction.push({
        caught: {
          coords: plane([x, px[1]]),
          guides: [{ from: [x, y], kind: 'dotted', to: [x, px[1]] }],
          point: null,
          rule: null,
          tag: null,
        },
        d: Math.abs(px[0] - x) + 0.01,
      });
    if (Math.abs(px[1] - y) <= TURN_REACH)
      direction.push({
        caught: {
          coords: plane([px[0], y]),
          guides: [{ from: [x, y], kind: 'dotted', to: [px[0], y] }],
          point: null,
          rule: null,
          tag: null,
        },
        d: Math.abs(px[1] - y) + 0.01,
      });
  }
  direction.sort((p, q) => p.d - q.d);
  const [first] = direction;
  if (first) return withReading(first.caught);
  return withReading(loose);
}

/** The angle reading at the point a new one follows (P1): from the side
 * before, else the side through it nearest the pointer, else level; an arc's
 * sweep from its start. With the 15° steps and equal angles it can catch. */
function turnGuide(px: Vec, context: CatchContext, at: Map<string, Vec>) {
  const { arc, before, elements, from, typed, view } = context;
  if (!from) return null;
  const screen = (xy: Vec) => toScreen(view, xy);
  const plane = (xy: Vec) => toPlane(view, xy);
  const vertex = arc ? arc.centre : from.coords;
  const there = plane(px);
  const far = dist(there, vertex);
  if (!far || dist(screen(there), screen(vertex)) < POINT_REACH) return null;
  // The reference ray, in plane radians, and the point at its end if any.
  let ref: { id: string | null; turn: number };
  if (arc)
    ref = {
      id: null,
      turn: Math.atan2(arc.start[1] - vertex[1], arc.start[0] - vertex[0]),
    };
  else if (before)
    ref = {
      id: [...at.entries()].find(([, xy]) => same(xy, before))?.[0] ?? null,
      turn: Math.atan2(before[1] - vertex[1], before[0] - vertex[0]),
    };
  else {
    const pointer = Math.atan2(there[1] - vertex[1], there[0] - vertex[0]);
    let found: { id: string; turn: number } | null = null;
    let gap = Number.POSITIVE_INFINITY;
    for (const element of elements) {
      const ends =
        element.type === 'segment' || element.type === 'line'
          ? [element.points]
          : element.type === 'polygon'
            ? element.points.map((id, i) => [
                id,
                element.points[(i + 1) % element.points.length],
              ])
            : [];
      for (const [a, b] of ends) {
        const other = a === from.id ? b : b === from.id ? a : null;
        const xy = other && at.get(other);
        if (!(other && xy)) continue;
        const turn = Math.atan2(xy[1] - vertex[1], xy[0] - vertex[0]);
        const apart = Math.abs(
          Math.atan2(Math.sin(pointer - turn), Math.cos(pointer - turn))
        );
        if (apart < gap) {
          gap = apart;
          found = { id: other, turn };
        }
      }
    }
    ref = found ?? { id: null, turn: there[0] >= vertex[0] ? 0 : Math.PI };
  }
  const pointer = Math.atan2(there[1] - vertex[1], there[0] - vertex[0]);
  // Signed turn from the reference: an arc counterclockwise only.
  let sweep = Math.atan2(
    Math.sin(pointer - ref.turn),
    Math.cos(pointer - ref.turn)
  );
  if (arc && sweep < 0) sweep += Math.PI * 2;
  const degrees = Math.abs(sweep) / DEGREE;
  const sign = sweep < 0 ? -1 : 1;
  const ray = (deg: number): Vec => {
    const turn = ref.turn + sign * deg * DEGREE;
    return [vertex[0] + far * Math.cos(turn), vertex[1] + far * Math.sin(turn)];
  };
  const guideFor = (deg: number, typedText: string | null) => {
    // On screen, y runs down: the arc is drawn from the screen angles.
    const [a, b] = [ray(0), ray(deg)].map((xy) =>
      sub(screen(xy), screen(vertex))
    );
    const start = Math.atan2(a[1], a[0]);
    let turn = Math.atan2(b[1], b[0]) - start;
    if (arc) {
      if (turn < 0) turn += Math.PI * 2;
    } else {
      if (turn > Math.PI) turn -= Math.PI * 2;
      if (turn < -Math.PI) turn += Math.PI * 2;
    }
    return {
      degrees: deg,
      kind: 'turn' as const,
      right: !arc && Math.abs(deg - 90) < 1e-6,
      start,
      sweep: turn,
      typed: typedText,
      vertex: screen(vertex),
    };
  };
  const options: {
    coords: Vec;
    guide: Guide;
    guides: Guide[];
    rule: PointRule | null;
    tag: string | null;
    typed: boolean;
  }[] = [];
  const typedValue = typed ? Number(typed) : Number.NaN;
  if (Number.isFinite(typedValue) && typedValue > 0 && typedValue < 360)
    options.push({
      coords: ray(typedValue),
      guide: guideFor(typedValue, typed),
      guides: [],
      rule: null,
      tag: null,
      typed: true,
    });
  else {
    const step = Math.round(degrees / TURN_STEP) * TURN_STEP;
    if (step > 0 && step < 360)
      options.push({
        coords: ray(step),
        guide: guideFor(step, null),
        guides: [],
        rule: null,
        tag: null,
        typed: false,
      });
    // As large as an angle already marked (P5), from a side's end.
    if (!arc && ref.id)
      for (const element of elements) {
        if (element.type !== 'angle') continue;
        const [p, v, q] = element.points.map((id) => at.get(id));
        if (!(p && v && q)) continue;
        const size = angleDegrees(p, v, q, element.reflex);
        if (Math.abs(size - step) < 1e-6) continue;
        options.push({
          coords: ray(size),
          guide: guideFor(size, null),
          guides: [{ id: element.id, kind: 'lit' }],
          rule: {
            at: from.id,
            ...(sign < 0 && { clockwise: true }),
            far: Math.round(far * 1e4) / 1e4,
            from: ref.id,
            kind: 'angle',
            of: element.id,
          },
          tag: m.drawing_board_catch_equal_angle({
            name: element.points
              .map(
                (id) =>
                  elements.find(
                    (each): each is Point =>
                      each.type === 'point' && each.id === id
                  )?.name ?? ''
              )
              .join(''),
          }),
          typed: false,
        });
      }
  }
  return { guide: guideFor(degrees, typed), options };
}
