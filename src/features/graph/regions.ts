import { functionRuns, markFunction } from './curves';
import { arcSweep } from './measure';
import type { Frame, GraphElement, Vec } from './model';
import type { View } from './view';

type Arc = Extract<GraphElement, { type: 'arc' }>;
type Row = Extract<GraphElement, { type: 'expression' }>;

/** Two paths meet only if both of their named endpoints really are on
 * each circle. The editor also allows an arc whose second point merely
 * fixes its direction. Joining two such arcs could create a false chord. */
export function arcRegion(
  first: Arc,
  second: GraphElement | undefined,
  points: Map<string, Vec>,
  view: View
) {
  if (second?.type !== 'arc' || second.hidden || first.id === second.id) return;
  const [a, b] = first.points;
  if (a === b || !second.points.includes(a) || !second.points.includes(b))
    return;
  const boundary = (arc: Arc) => {
    const c = points.get(arc.center);
    const [p, q] = arc.points.map((id) => points.get(id));
    if (!(c && p && q)) return;
    const { start, end, r } = arcSweep(c, p, q, arc.clockwise);
    if (
      !r ||
      Math.abs(Math.hypot(q[0] - c[0], q[1] - c[1]) - r) *
        Math.max(view.ppuX, view.ppuY) >
        0.5
    )
      return;
    return { c, end, first: arc.points[arc.clockwise ? 1 : 0], r, start };
  };
  const left = boundary(first);
  const right = boundary(second);
  if (!(left && right)) return;
  return [left, right] as const;
}

/** Both rows use the very same sample positions. Walk their continuous
 * runs together so a gap in either one starts a new closed contour. */
export function curveRegions(
  row: Row,
  other: GraphElement | undefined,
  frame: Frame,
  view: View
): Vec[][] {
  if (!row.fillRange) return [];
  const from = markFunction(row.latex);
  if (!from) return [];
  const to = row.fillTo === undefined ? undefined : other;
  if (
    row.fillTo !== undefined &&
    (!to || to.hidden || to.type !== 'expression' || to.id === row.id)
  )
    return [];
  const lower = to?.type === 'expression' ? markFunction(to.latex) : null;
  if (to && !lower) return [];
  const [a, b] = row.fillRange;
  const lo = Math.max(
    a,
    view.left,
    from.domain?.[0] ?? a,
    lower?.domain?.[0] ?? a
  );
  const hi = Math.min(
    b,
    view.left + frame.w / view.ppuX,
    from.domain?.[1] ?? b,
    lower?.domain?.[1] ?? b
  );
  if (!(lo < hi)) return [];
  const runs = (curve: Row) =>
    functionRuns(curve, lo, hi, 2 / view.ppuX, frame.h / view.ppuY);
  const top = runs(row);
  if (to?.type !== 'expression')
    return top.map((run) => {
      const end = run.at(-1);
      if (end) run.push([end[0], 0], [run[0][0], 0]);
      return run;
    });
  const bottom = runs(to);
  const contours: Vec[][] = [];
  let i = 0,
    j = 0,
    u = 0,
    v = 0;
  while (i < top.length && j < bottom.length) {
    const one = top[i],
      two = bottom[j];
    while (u < one.length && one[u][0] < two[v][0]) u++;
    while (v < two.length && u < one.length && two[v][0] < one[u][0]) v++;
    const first = u;
    const last = v;
    while (u < one.length && v < two.length && one[u][0] === two[v][0]) {
      u++;
      v++;
    }
    if (u - first >= 2)
      contours.push(one.slice(first, u).concat(two.slice(last, v).reverse()));
    if (u === one.length) {
      i++;
      u = 0;
    }
    if (v === two.length) {
      j++;
      v = 0;
    }
  }
  return contours;
}
