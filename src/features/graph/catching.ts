/* Catching while a point is placed (Epo 2026-12-06, board 11): one catch at a
 * time, a typed angle first, then a point or crossing (a side's middle and a
 * tangent's touching point count as points), then a side or circle, then a
 * grid point, then an angle, a parallel or perpendicular, an equal length or
 * angle, or lining up with a point: of these, those at the point followed or
 * on what it belongs to first (Epo 2026-12-07), and only sides and angles
 * whose points are all labelled. What it catches on a side, at a crossing
 * or touching point, or at an equal length or angle comes with the rule that
 * keeps it there (rules.ts); a typed angle, an angle step, a parallel and
 * lining up only place: in their direction to a ten-thousandth, as a rule
 * keeps its place, a lined-up point's free coordinate to a tenth of the
 * grid's small step, as a loose click lands. Alt catches nothing. */
import { m } from '@/i18n';
import { namedPoints } from './marks';
import { angleDegrees } from './measure';
import type { GraphElement, PointRule, Vec } from './model';
import {
  crossings,
  gapTo,
  isTrack,
  nearestOn,
  touchPoints,
  tracksOf,
} from './rules';
import { toPlane, toScreen, type View } from './view';

type Point = Extract<GraphElement, { type: 'point' }>;

/** How near, on screen, each kind catches. */
const POINT_REACH = 11;
const TRACK_REACH = 8;
const TURN_REACH = 6;
/** Hints landing this near each other on screen are one place, one of them
 * shown by a fixed order, so a tiny move doesn't swap between equal sides. */
const TIE_REACH = 1;
/** The angle reading's steps (P1). */
const TURN_STEP = 15;
const DEGREE = Math.PI / 180;

/** What the overlay draws for a catch: the angle reading at a corner (from
 * `start` radians turning `sweep`, a right-angle square at 90°), an element
 * lit (a polygon's `side` alone, by its number), a dotted line to a point
 * lined up with, or a tangent's right angle. */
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
  | { id: string; kind: 'lit'; side?: number }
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
  /** The drawn grid's small step in pixels, 0 with none drawn: a grid point
   * `base` lands on within a quarter of it (and a guide's reach) wins over
   * the guides. */
  gridStep: number;
  /** To a tenth of the grid's small step, as a loose click lands: a
   * lined-up point's free coordinate, so no long tail is stored. */
  tenths(at: Vec): Vec;
  /** The point the new one follows (a side's first end, the polygon's last
   * corner, a circle's centre), for angles, parallels, lengths, tangents. */
  from: Point | null;
  /** The polygon's side before, by its far end: the angle is read from it. */
  before: Point | null;
  /** The sides of what is being built, by their ends' ids: a length can
   * equal them too (P5). */
  sides: readonly (readonly [string, string])[];
  /** An arc's or sector's centre and start: its sweep is read instead. */
  arc: { centre: Vec; start: Vec } | null;
  /** Elements not to catch on: the dragged point and what moves with it. */
  exclude: ReadonlySet<string>;
  /** A number typed for the angle (P1), not yet entered. */
  typed: string | null;
  /** Alt held: nothing caught. */
  free: boolean;
};

const dist = (a: Vec, b: Vec) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const same = (a: Vec, b: Vec) => dist(a, b) < 1e-7;
const turnOf = (degrees: number) => ((degrees % 360) + 360) % 360;
/** To a ten-thousandth, as a rule's place is kept (rules.ts): a direction
 * caught stays exact, with no long tail. */
const tenThousandths = ([x, y]: Vec): Vec => [
  Math.round(x * 1e4) / 1e4 || 0,
  Math.round(y * 1e4) / 1e4 || 0,
];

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

/** The straight pieces a new side can line up with, by the ids of their
 * ends: each side of a segment, line or polygon, lit as it catches (a
 * polygon's side alone), and the sides of what is being built. A side with an
 * end not labelled has no name to give a hint (Epo 2026-12-07): none. */
function piecesOf(
  tracks: readonly GraphElement[],
  sides: readonly (readonly [string, string])[],
  labels: ReadonlyMap<string, string>
) {
  const out: {
    a: string;
    b: string;
    lit: Guide | null;
    name: string;
    of: string | null;
  }[] = [];
  const add = (a: string, b: string, of: string | null, side?: number) => {
    const [first, second] = [labels.get(a), labels.get(b)];
    if (!(first && second)) return;
    out.push({
      a,
      b,
      lit:
        of === null
          ? null
          : { id: of, kind: 'lit', ...(side !== undefined && { side }) },
      name: `${first}${second}`,
      of,
    });
  };
  for (const element of tracks)
    if (element.type === 'segment' || element.type === 'line')
      add(element.points[0], element.points[1], element.id);
    else if (element.type === 'polygon')
      for (const [i, a] of element.points.entries())
        add(a, element.points[(i + 1) % element.points.length], element.id, i);
  for (const [a, b] of sides) add(a, b, null);
  return out;
}

/** What the point followed belongs to, by id: what it is an end, corner or
 * centre of, and what its rule keeps it on. Hints on their sides and lining
 * up with their points come first. */
function belongingTo(from: Point, elements: readonly GraphElement[]) {
  const out = new Set<string>();
  for (const element of elements)
    if (namedPoints(element).includes(from.id)) out.add(element.id);
  const rule = from.rule;
  if (rule?.kind === 'on' || rule?.kind === 'touch') out.add(rule.of);
  if (rule?.kind === 'cross') for (const id of rule.of) out.add(id);
  return out;
}

/** Where the next point lands and what holds it there. */
export function catchAt(px: Vec, context: CatchContext): Caught {
  const { arc, elements, exclude, fresh, from, view } = context;
  const plane = (screen: Vec) => toPlane(view, screen);
  const screen = (at: Vec) => toScreen(view, at);
  const all = [...elements, ...fresh];
  const at = new Map<string, Vec>();
  const names = new Map<string, string>();
  // The names drawn: a hidden point's isn't.
  const labels = new Map<string, string>();
  for (const element of all)
    if (element.type === 'point') {
      at.set(element.id, element.coords);
      if (element.name) names.set(element.id, element.name);
      if (element.name && !element.hidden) labels.set(element.id, element.name);
    }
  const loose: Caught = {
    coords: context.base(px),
    guides: [],
    point: null,
    rule: null,
    tag: null,
  };
  if (context.free) return loose;

  // A typed angle wins over anything in reach (P1).
  const reading = turnGuide(px, context, at, labels);
  if (reading?.typed)
    return {
      ...loose,
      coords: reading.typed.coords,
      guides: [reading.typed.guide],
    };

  // A point already there (S1): not the dragged one, nor what moves with it.
  const points = all.filter(
    (element): element is Point =>
      element.type === 'point' && !exclude.has(element.id)
  );
  let nearest: Point | null = null;
  let reach = POINT_REACH;
  for (const point of points) {
    if (point.hidden) continue;
    const d = dist(screen(point.coords), px);
    if (d <= reach) {
      reach = d;
      nearest = point;
    }
  }
  if (nearest) return { ...loose, coords: nearest.coords, point: nearest };

  // What can be stood on, each one's pieces and circles worked out once.
  const tracks = elements
    .filter((element) => isTrack(element) && !exclude.has(element.id))
    .map((element) => ({ element, pieces: tracksOf(element, at) }));
  // The reading shows wherever the point lands, caught or not.
  const withReading = (caught: Caught): Caught => {
    if (!reading || caught.guides.some(({ kind }) => kind === 'turn'))
      return caught;
    const turn = turnGuide(screen(caught.coords), context, at, labels);
    return turn
      ? { ...caught, guides: [turn.guide, ...caught.guides] }
      : caught;
  };
  const taken = (xy: Vec) => points.some((point) => same(point.coords, xy));

  // Point-like catches: a side's middle, a crossing, a tangent's touch.
  type Candidate = { caught: Caught; d: number };
  let best: Candidate | null = null;
  const offer = (coords: Vec, d: number, caught: Omit<Caught, 'coords'>) => {
    if (!best || d < best.d) best = { caught: { ...caught, coords }, d };
  };
  for (const { element, pieces } of tracks) {
    if (element.type !== 'segment' && element.type !== 'polygon') continue;
    for (const piece of pieces) {
      if (piece.kind !== 'line') continue;
      const mid: Vec = [
        (piece.a[0] + piece.b[0]) / 2,
        (piece.a[1] + piece.b[1]) / 2,
      ];
      const d = dist(screen(mid), px);
      if (d <= POINT_REACH && !taken(mid))
        offer(mid, d, {
          guides: [],
          point: null,
          rule: { kind: 'on', of: element.id, t: piece.offset + 0.5 },
          tag: m.drawing_board_catch_midpoint({
            name: nameOf(element, names, piece.offset),
          }),
        });
    }
  }
  // Crossings only of pieces in reach, which a crossing in reach is on.
  const there = plane(px);
  const reachPlane = POINT_REACH / Math.min(view.ppuX, view.ppuY);
  const near = tracks.flatMap(({ element, pieces }) => {
    const close = pieces.filter((piece) => gapTo(piece, there) <= reachPlane);
    return close.length ? [{ element, pieces: close }] : [];
  });
  for (let i = 0; i < near.length; i++)
    for (let j = i + 1; j < near.length; j++)
      for (const xy of crossings(near[i].pieces, near[j].pieces)) {
        const d = dist(screen(xy), px);
        if (d <= POINT_REACH && !taken(xy))
          offer(xy, d, {
            guides: [],
            point: null,
            rule: {
              kind: 'cross',
              of: [near[i].element.id, near[j].element.id],
            },
            tag: m.drawing_board_catch_crossing(),
          });
      }
  if (from)
    for (const {
      element,
      pieces: [track],
    } of tracks) {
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
  for (const { element } of near) {
    const on = nearestOn(element, there, at);
    if (!on) continue;
    const d = dist(screen(on.coords), px);
    if (d > TRACK_REACH) continue;
    const straight =
      element.type === 'segment' ||
      element.type === 'line' ||
      element.type === 'polygon';
    // The closing side's far end reads as its count of sides.
    const side =
      element.type === 'polygon' ? Math.floor(on.t) % element.points.length : 0;
    offer(on.coords, d, {
      guides: [
        {
          id: element.id,
          kind: 'lit',
          ...(element.type === 'polygon' && { side }),
        },
      ],
      point: null,
      rule: { kind: 'on', of: element.id, t: on.t },
      tag: straight
        ? m.drawing_board_catch_on({ name: nameOf(element, names, side) })
        : m.drawing_board_catch_on_circle(),
    });
  }
  if (best) return withReading((best as Candidate).caught);

  // A drawn grid's point near enough wins over the guides.
  const gridReach = Math.min(TURN_REACH, context.gridStep / 4);
  if (gridReach > 0 && dist(screen(loose.coords), px) <= gridReach)
    return withReading(loose);

  // An angle step, a parallel or perpendicular, an equal length or angle,
  // lining up: those at the point followed, on what it belongs to or on what
  // is being built first (`related`), then the one needing the least move.
  const direction: (Candidate & { related: boolean })[] = [];
  const own = from ? belongingTo(from, all) : new Set<string>();
  // The points of those and of what is being built, to line up with first.
  const kin = new Set([
    ...fresh.map(({ id }) => id),
    ...context.sides.flat(),
    ...all.flatMap((element) =>
      own.has(element.id) ? namedPoints(element) : []
    ),
  ]);
  for (const option of reading?.options ?? []) {
    const d = dist(screen(option.coords), px);
    if (d <= TURN_REACH)
      direction.push({
        caught: {
          coords: option.coords,
          guides: [option.guide, ...option.guides],
          point: null,
          rule: option.rule,
          tag: option.tag,
        },
        d,
        related: true,
      });
  }
  if (from && !arc && dist(screen(from.coords), px) > POINT_REACH) {
    const pieces = piecesOf(
      tracks.map(({ element }) => element),
      context.sides,
      labels
    );
    for (const piece of pieces) {
      const [a, b] = [at.get(piece.a), at.get(piece.b)];
      if (!(a && b) || same(a, b)) continue;
      const lit: Guide[] = piece.lit ? [piece.lit] : [];
      const related = piece.of === null || own.has(piece.of);
      // Parallel or perpendicular to a side not through the point followed,
      // in plane units: a graph's x and y scales may differ.
      if (piece.a !== from.id && piece.b !== from.id) {
        const size = dist(a, b);
        const unit: Vec = [(b[0] - a[0]) / size, (b[1] - a[1]) / size];
        for (const [axis, tag] of [
          [unit, m.drawing_board_catch_parallel({ name: piece.name })],
          [
            [-unit[1], unit[0]] as Vec,
            m.drawing_board_catch_perpendicular({ name: piece.name }),
          ],
        ] as const) {
          const along =
            (there[0] - from.coords[0]) * axis[0] +
            (there[1] - from.coords[1]) * axis[1];
          const onto: Vec = [
            from.coords[0] + axis[0] * along,
            from.coords[1] + axis[1] * along,
          ];
          const d = dist(screen(onto), px);
          if (d <= TURN_REACH)
            direction.push({
              caught: {
                coords: tenThousandths(onto),
                guides: lit,
                point: null,
                rule: null,
                tag,
              },
              d,
              related,
            });
        }
      }
      // As long as that side (P5), one through the point followed too.
      const want = dist(a, b);
      const now = dist(there, from.coords);
      if (!now) continue;
      const coords: Vec = [
        from.coords[0] + ((there[0] - from.coords[0]) / now) * want,
        from.coords[1] + ((there[1] - from.coords[1]) / now) * want,
      ];
      const d = dist(screen(coords), px);
      if (d <= TURN_REACH)
        direction.push({
          caught: {
            coords,
            guides: lit,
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
            tag: m.drawing_board_catch_equal({ name: piece.name }),
          },
          d,
          related,
        });
    }
  }
  // Straight above, below or level with a point (P2).
  const [freeX, freeY] = context.tenths(plane(px));
  for (const point of points) {
    if (point.hidden || point.id === from?.id) continue;
    const [x, y] = screen(point.coords);
    const lined: [number, Vec][] = [
      [Math.abs(px[0] - x), [point.coords[0], freeY]],
      [Math.abs(px[1] - y), [freeX, point.coords[1]]],
    ];
    for (const [gap, coords] of lined)
      if (gap <= TURN_REACH)
        direction.push({
          caught: {
            coords,
            guides: [{ from: [x, y], kind: 'dotted', to: screen(coords) }],
            point: null,
            rule: null,
            tag: null,
          },
          d: gap,
          related: kin.has(point.id),
        });
  }
  let first: (typeof direction)[number] | null = null;
  for (const hint of direction)
    if (
      !first ||
      (hint.related && !first.related) ||
      (hint.related === first.related && hint.d < first.d)
    )
      first = hint;
  if (!first) return withReading(loose);
  // Those landing where it does are one place: one keeping a rule shows,
  // then a related one, then the first listed.
  const place = screen(first.caught.coords);
  const rank = (hint: (typeof direction)[number]) =>
    (hint.caught.rule ? 2 : 0) + (hint.related ? 1 : 0);
  const shown = direction
    .filter((hint) => dist(screen(hint.caught.coords), place) <= TIE_REACH)
    .reduce((best, hint) => (rank(hint) > rank(best) ? hint : best));
  return withReading(shown.caught);
}

/** The angle reading at the point a new one follows (P1): from the side
 * before, else the side through it nearest the pointer, else level; an arc's
 * sweep from its start. With a typed angle to place at, and the 15° steps and
 * equal angles it can catch: an angle with its points labelled, which names
 * it. */
function turnGuide(
  px: Vec,
  context: CatchContext,
  at: ReadonlyMap<string, Vec>,
  labels: ReadonlyMap<string, string>
) {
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
      id: before.id,
      turn: Math.atan2(
        before.coords[1] - vertex[1],
        before.coords[0] - vertex[0]
      ),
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
  const guideFor = (deg: number, typedText: string | null): Guide => {
    // On screen, y runs down: the arc is drawn from the screen angles, an
    // arc's counterclockwise sweep turning the negative way there.
    const [a, b] = [ray(0), ray(deg)].map((xy) => {
      const [x, y] = screen(xy);
      const [vx, vy] = screen(vertex);
      return [x - vx, y - vy];
    });
    const start = Math.atan2(a[1], a[0]);
    let turn = Math.atan2(b[1], b[0]) - start;
    if (arc) {
      // A tiny turn is float error at the start: none, not a full turn.
      if (turn > 1e-9) turn -= Math.PI * 2;
      else if (turn > 0) turn = 0;
    } else {
      if (turn > Math.PI) turn -= Math.PI * 2;
      if (turn < -Math.PI) turn += Math.PI * 2;
    }
    return {
      degrees: deg,
      kind: 'turn',
      right: !arc && Math.abs(deg - 90) < 1e-6,
      start,
      sweep: turn,
      typed: typedText,
      vertex: screen(vertex),
    };
  };
  const guide = guideFor(degrees, typed);
  const typedValue = typed ? Number(typed) : Number.NaN;
  // A typed angle exactly, on its ray as far out as the pointer.
  if (Number.isFinite(typedValue) && typedValue > 0 && typedValue < 360)
    return {
      guide,
      options: [],
      typed: {
        coords: tenThousandths(ray(typedValue)),
        guide: guideFor(typedValue, typed),
      },
    };
  const options: {
    coords: Vec;
    guide: Guide;
    guides: Guide[];
    rule: PointRule | null;
    tag: string | null;
  }[] = [];
  const step = Math.round(degrees / TURN_STEP) * TURN_STEP;
  if (step > 0 && step < 360)
    options.push({
      coords: tenThousandths(ray(step)),
      guide: guideFor(step, null),
      guides: [],
      rule: null,
      tag: null,
    });
  // As large as an angle already marked (P5), from a side's end.
  if (!arc && ref.id)
    for (const element of elements) {
      if (element.type !== 'angle') continue;
      const [p, v, q] = element.points.map((id) => at.get(id));
      const named = element.points.map((id) => labels.get(id));
      if (!(p && v && q && named.every(Boolean))) continue;
      const angleName = named.join('');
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
          name: angleName,
        }),
      });
    }
  return { guide, options, typed: null };
}
