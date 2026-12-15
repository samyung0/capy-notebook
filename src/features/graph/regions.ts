import { functionRuns, markFunction } from './curves';
import { arcSweep } from './measure';
import type { Frame, GraphElement, Vec } from './model';
import type { View } from './view';

type Arc = Extract<GraphElement, { type: 'arc' }>;
type Row = Extract<GraphElement, { type: 'expression' }>;

type Edge = Extract<GraphElement, { type: 'arc' | 'segment' }>;
type Step =
  | { to: Vec }
  | { c: Vec; start: number; end: number; r: number; reverse: boolean };

export function nextVertex(edge: Edge, from: string) {
  const [a, b] = edge.points;
  if (a === b) return;
  if (a === from) return b;
  if (b === from) return a;
}

/** A direction point need not be on the circle. Only join real endpoints,
 * to avoid silently introducing a chord when an edit breaks a boundary. */
function arcEdge(arc: Arc, points: Map<string, Vec>, view: View) {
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
  return { c, end, r, start };
}

/** Walk from the second named point back to the first. The painter traces
 * the starting arc counterclockwise, so reverse the walk for clockwise arcs.
 * Never follow another edge's own fill references. */
export function arcRegion(
  first: Arc,
  elements: Map<string, GraphElement>,
  points: Map<string, Vec>,
  view: View
): Step[] | undefined {
  if (!first.fillTo || !arcEdge(first, points, view)) return;
  const ids = typeof first.fillTo === 'string' ? [first.fillTo] : first.fillTo;
  const start = first.points[first.clockwise ? 1 : 0];
  let current = first.points[first.clockwise ? 0 : 1];
  const seen = new Set<string>();
  const steps: Step[] = [];
  for (let i = 0; i < ids.length; i++) {
    const edge = elements.get(ids[first.clockwise ? ids.length - 1 - i : i]);
    if (
      !edge ||
      edge.hidden ||
      edge.id === first.id ||
      (edge.type !== 'segment' && edge.type !== 'arc') ||
      current === start ||
      seen.has(current)
    )
      return;
    seen.add(current);
    const next = nextVertex(edge, current);
    if (!next) return;
    if (edge.type === 'segment') {
      const to = points.get(next);
      if (!to) return;
      steps.push({ to });
    } else {
      const arc = arcEdge(edge, points, view);
      if (!arc) return;
      steps.push({
        ...arc,
        reverse: edge.points[edge.clockwise ? 1 : 0] !== current,
      });
    }
    current = next;
  }
  return current === start && steps.length ? steps : undefined;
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
