import { html, nothing } from 'lit';
import { live } from 'lit/directives/live.js';
import { BOARD_CATALOG } from '@/api/board.generated';
import { faceRef, frontFace, offLine } from '@/features/solid/catch';
import {
  areaOf,
  type CutSite,
  crease,
  cutPoint,
  edgesOf,
  extrude,
  fold,
  type Hinge,
  hinges,
  locationOf,
  parallelDepth,
  raiseAxes,
  type Site,
  sheetOf,
  sitesOf,
  sliceParallel,
  sliceSolid,
} from '@/features/solid/construction';
import type { Box, Projection } from '@/features/solid/figure';
import type { PointRef } from '@/features/solid/form';
import { measurementText } from '@/features/solid/measurementText';
import {
  add,
  dot,
  LETTERS,
  samePlace,
  sub,
  type Vec,
  type Vec3,
} from '@/features/solid/mesh';
import { planeDelta } from '@/features/solid/moveSurface';
import {
  carryDiscarded,
  planarConvex,
  type Surface,
} from '@/features/solid/surface';
import { m } from '@/i18n';
import { numberField, selectField } from './solidFields';
import { rounded } from './solidHandles';
import {
  drawNetMatch,
  type Net,
  netKeepsMarks,
  netPanel,
  pinNetEdge,
  setNetBase,
} from './solidNet';

type Base = { mode: 'base'; points: Vec[]; spacing: number };
type Parallel = { face: number; unit: 'height' | 'percent'; value: string };
type SectionLabel = { measure: 'area' } | { measure: 'distance'; base: number };
type Pick =
  | { mode: 'crease'; sites: Site[]; result?: never }
  | {
      mode: 'cut';
      dotted?: boolean;
      shaded?: boolean;
      measure?: SectionLabel['measure'];
      labels?: string[];
      sites: CutSite[];
      parallel?: Parallel;
      result?: 'positive' | 'negative' | 'section' | 'outline';
    };
type Bend = {
  mode: 'fold';
  sheet: Surface;
  hinges: Hinge[];
  selected: number;
  value: string;
  crease?: Pick;
};
type Displacement = [string, string];
type Raise = {
  shift: Displacement;
  footprint: string;
  position: Displacement;
  mode: 'raise';
  sheet: Surface;
  face: number;
  kind: 'pyramid' | 'prism';
  value: string;
  base?: Base;
};
type Shade = { mode: 'shade'; labels: string[]; face: number; region?: Site[] };
const maxRegion = BOARD_CATALOG.limits.SOLID_FACE_CORNERS_MAX;
export type Operation = Base | Pick | Bend | Raise | Shade | Net;
function shadeSites(s: Surface, op: Shade): Site[] {
  return op.region ?? s.faces[op.face].map((a) => ({ a, b: a, t: 0 }));
}
function validRegion(s: Surface, sites: Site[]) {
  return (
    sites.length >= 3 &&
    sites.length <= maxRegion &&
    planarConvex(sites.map((p) => locationOf(s, p)))
  );
}
const siteRef = ({ a, b, t }: Site): PointRef =>
  a === b ? { corner: a, part: 0 } : { edge: [a, b], part: 0, t };
type RaiseDrag = {
  hold: { at: Vec; scale: number; vertex: number };
  move: (to: Vec) => void;
  end: (keep: boolean) => void;
};
export type Draft = { source: Surface; op: Operation; drag?: RaiseDrag };
export const letters = (ids: number[]) => ids.map((i) => LETTERS[i]).join('');
const pickCount = (p: Pick) => (p.mode === 'cut' ? 3 : 2);
export function beginFold(sheet: Surface, index = 0, from?: Pick): Bend {
  const options = hinges(sheet);
  return {
    crease: from,
    hinges: options,
    mode: 'fold',
    selected: index,
    sheet,
    value: rounded(options[index].angle),
  };
}
export const beginRaise = (
  sheet: Surface,
  face: number,
  kind: Raise['kind'],
  base?: Base
): Raise => ({
  base,
  face,
  footprint: '100',
  kind,
  mode: 'raise',
  position: ['0', '0'],
  sheet,
  shift: ['0', '0'],
  value: '',
});
// Only the typed quantity determines the cut. The other field may be rounded for display.
function cutValues(source: Surface, cut: Parallel) {
  const depth = parallelDepth(source, cut.face);
  const value = Number(cut.value);
  const height = cut.unit === 'height' ? value : (depth * value) / 100;
  const percent = cut.unit === 'percent' ? value : (100 * value) / depth;
  return { depth, height, percent };
}
function cutResult(source: Surface, op: Extract<Pick, { mode: 'cut' }>) {
  if (!op.parallel) return sliceSolid(source, op.sites);
  return sliceParallel(
    source,
    op.parallel.face,
    cutValues(source, op.parallel).height
  );
}

function sectionLabel(
  op: Extract<Pick, { mode: 'cut' }>
): SectionLabel | undefined {
  if (op.result !== 'outline') return;
  if (op.measure === 'area') return { measure: 'area' };
  if (op.measure === 'distance' && op.parallel)
    return { base: op.parallel.face, measure: 'distance' };
}

export function draftSectionLabel({ source, op }: Draft) {
  if (op.mode !== 'cut') return null;
  const label = sectionLabel(op);
  if (!label) return null;
  const slice = cutResult(source, op);
  return slice ? { ...label, at: slice.outline } : null;
}

export function outcome({ source, op }: Draft): Surface | null {
  switch (op.mode) {
    case 'net':
      return op.blocked ? null : op.preview;
    case 'shade':
      return source;
    case 'base':
      return sheetOf(op.points);
    case 'raise': {
      const footprint = Number(op.footprint);
      const [x, y] = op.shift;
      const [u, v] = op.position;
      if (!x || !y || (footprint < 100 && (!u || !v))) return null;
      return extrude(op.sheet, op.face, op.kind, Number(op.value), !!op.base, {
        footprint,
        position: [Number(u), Number(v)],
        shift: [Number(x), Number(y)],
      });
    }
    case 'fold':
      return op.value.trim()
        ? fold(op.sheet, op.hinges[op.selected], Number(op.value))
        : null;
    case 'crease': {
      const next = crease(source, op.sites);
      return next && carryDiscarded(source, next, false);
    }
    case 'cut': {
      if (op.result === 'outline') return source;
      if (!op.result) return null;
      const cut = cutResult(source, op);
      const kept = cut?.[op.result];
      if (!cut || !kept) return null;
      if (op.result === 'section') return kept;
      // An earlier cut's dots stay where their corners do.
      return carryDiscarded(
        source,
        op.dotted ? { ...kept, discarded: cut.discarded(op.result) } : kept,
        false
      );
    }
  }
}
export function draftPreview(draft: Draft) {
  const { op, source } = draft;
  if (op.mode === 'net') return op.preview;
  if (op.mode === 'fold' || op.mode === 'raise')
    return outcome(draft) ?? op.sheet;
  return op.mode === 'cut' && op.result ? (outcome(draft) ?? source) : source;
}
type RaiseHandle = { at: Vec; key: 'shift' | 'position' };

function raiseHandles(op: Raise, p: Projection): RaiseHandle[] {
  const part = p.form[0];
  const start = op.sheet.vertices.length;
  if (part.kind !== 'surface' || part.vertices.length <= start) return [];
  const count = op.base ? start : op.sheet.faces[op.face].length;
  const centre = (first: number, n: number): Vec => {
    const point: Vec = [0, 0];
    for (const [x, y] of p.points.slice(first, first + n)) {
      point[0] += x / n;
      point[1] += y / n;
    }
    return point;
  };
  const top = op.kind === 'prism' ? count : 1;
  const handles: RaiseHandle[] = [
    { at: centre(part.vertices.length - top, top), key: 'shift' },
  ];
  if (Number(op.footprint) < 100)
    handles.push({ at: centre(start, count), key: 'position' });
  return handles;
}

// Drag in the same local frame as the typed offsets. The original vertices
// never move, so pin one to keep the preview under the pointer.
export function grabRaise(
  draft: Draft,
  p: Projection,
  at: Vec,
  refresh: () => void
): RaiseDrag | undefined {
  const { op } = draft;
  if (op.mode !== 'raise' || !p.scale) return;
  let hit: RaiseHandle | undefined;
  let best = 16;
  for (const handle of raiseHandles(op, p)) {
    const d = Math.hypot(handle.at[0] - at[0], handle.at[1] - at[1]);
    if (d < best) {
      best = d;
      hit = handle;
    }
  }
  if (!hit) return;
  const { key } = hit;
  const before = op[key];
  const { sheet } = op;
  const axes = raiseAxes(
    op.base
      ? sheet.vertices
      : sheet.faces[op.face].map((i) => sheet.vertices[i])
  );
  const drag: RaiseDrag = {
    end: (keep) => {
      if (draft.drag !== drag) return;
      draft.drag = undefined;
      if (!keep) op[key] = before;
      refresh();
    },
    hold: { at: p.points[0], scale: p.scale, vertex: 0 },
    move: ([x, y]) => {
      if (draft.drag !== drag || draft.op !== op) return;
      const by = planeDelta(axes.n, p.turn, [
        (x - at[0]) / p.scale,
        (y - at[1]) / p.scale,
      ]);
      if (!by) return;
      const previous = op[key];
      op[key] = [
        rounded(Number(before[0]) + dot(axes.along, by)),
        rounded(Number(before[1]) + dot(axes.across, by)),
      ];
      if (outcome(draft)) refresh();
      else op[key] = previous;
    },
  };
  draft.drag = drag;
  return drag;
}

export const onOriginal = (op: Operation) =>
  op.mode === 'shade' ||
  (op.mode === 'cut' && (!op.result || op.result === 'outline'));
export const keepMarks = (op: Operation) =>
  (op.mode === 'fold' && !op.crease) ||
  (op.mode === 'net' && netKeepsMarks(op)) ||
  onOriginal(op);
const grid = (box: Box, spacing: number) => {
  const x = box.x + box.w / 2,
    y = box.y + box.h / 2;
  const scale = Math.max(1, Math.min(box.w, box.h)) / (spacing * 2);
  const toScreen = ([u, v]: Vec): Vec => [x + scale * u, y - scale * v];
  const fromScreen = ([u, v]: Vec): Vec => [
    Math.round(((u - x) * 2) / scale) / 2,
    Math.round(((y - v) * 2) / scale) / 2,
  ];
  return { fromScreen, toScreen };
};
function siteAt(source: Surface, p: Projection, at: Vec) {
  let best = 16;
  let result: Site | undefined;
  for (const site of sitesOf(source)) {
    const { a, b } = site;
    const [x, y] = mid(p.points[a], p.points[b]);
    const distance = Math.hypot(x - at[0], y - at[1]);
    if (distance < best) {
      best = distance;
      result = site;
    }
  }
  if (result) return result;
  best = 10;
  for (const [a, b] of edgesOf(source)) {
    const { off, t } = offLine(at, [p.points[a], p.points[b]]);
    if (off < best) {
      best = off;
      result = { a, b, t: Math.round(t * 100) / 100 };
    }
  }
  return result;
}
function pickSite(sites: CutSite[], site: Site, limit: number) {
  const found = sites.findIndex(
    (p) => 'a' in p && p.a === site.a && p.b === site.b && p.t === site.t
  );
  if (found >= 0) sites.splice(found, 1);
  else if (sites.length < limit) sites.push({ ...site });
}
export function draftClick(
  { op, source }: Draft,
  p: Projection,
  box: Box,
  at: Vec
) {
  if (op.mode === 'net') {
    if (pinNetEdge(op, p.points, at)) return;
    const hit = frontFace(p, at);
    if (hit && !op.blocked) setNetBase(op, faceRef(p, hit.flat).face);
  } else if (op.mode === 'base') {
    const q = grid(box, op.spacing).fromScreen(at);
    if (
      op.points.length < 8 &&
      q.every((n) => Math.abs(n) <= op.spacing) &&
      !op.points.some(([x, y]) => x === q[0] && y === q[1])
    )
      op.points.push(q);
  } else if (op.mode === 'shade') {
    if (op.region) {
      const hit = siteAt(source, p, at);
      if (hit) pickSite(op.region, hit, maxRegion);
    } else {
      const hit = frontFace(p, at);
      if (hit) op.face = faceRef(p, hit.flat).face;
    }
  } else if (op.mode === 'raise' && !op.base && !op.value) {
    const flat = frontFace(p, at)?.flat;
    if (flat) op.face = faceRef(p, flat).face;
  } else if (op.mode === 'cut' && op.parallel && !op.result) {
    const hit = frontFace(p, at);
    if (hit) op.parallel.face = faceRef(p, hit.flat).face;
  } else if ((op.mode === 'cut' || op.mode === 'crease') && !op.result) {
    const site = siteAt(source, p, at);
    if (site) pickSite(op.sites, site, pickCount(op));
    else if (op.mode === 'cut') {
      const hit = frontFace(p, at);
      if (!hit) return;
      const point = add(hit.spot, sub(source.vertices[0], p.solid.vertices[0]));
      const index = op.sites.findIndex(
        (s) => 'point' in s && samePlace(s.point, point)
      );
      if (index >= 0) op.sites.splice(index, 1);
      else if (op.sites.length < 3)
        op.sites.push({ face: faceRef(p, hit.flat).face, point });
    }
  }
}

const mid = ([x, y]: Vec, [u, v]: Vec): Vec => [(x + u) / 2, (y + v) / 2];
export function modelPoint(s: Surface, p: Projection, q: Vec3) {
  // Match the offset introduced by solidOf, including the vertical centring.
  return p.onScreen(sub(q, sub(s.vertices[0], p.solid.vertices[0])));
}
export function drawDraft(
  ctx: CanvasRenderingContext2D,
  draft: Draft,
  p: Projection,
  box: Box,
  ink: string,
  paper: string
) {
  const { source, op } = draft;
  ctx.save();
  const path = (ps: Vec[], closed = false) => {
    if (!ps.length) return;
    ctx.beginPath();
    ctx.moveTo(...ps[0]);
    for (const q of ps.slice(1)) ctx.lineTo(...q);
    if (closed) {
      ctx.closePath();
      ctx.fillStyle =
        op.mode === 'cut' && op.result === 'outline' && op.shaded
          ? 'rgba(117,87,223,0.36)'
          : 'rgba(117,87,223,0.18)';
      ctx.fill();
    }
    ctx.stroke();
  };
  const dot = ([x, y]: Vec, r: number, fill: string) => {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, 2 * Math.PI);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.stroke();
  };
  ctx.lineJoin = 'round';
  ctx.font = 'bold 13px Arial, sans-serif';
  ctx.textAlign = 'center';
  const accent = '#7557df';
  ctx.strokeStyle = accent;
  ctx.lineWidth = 2;
  if (op.mode === 'net') {
    if (!op.blocked) {
      const face = op.preview.faces[op.base].map((i) => p.points[i]);
      ctx.strokeStyle = 'transparent';
      path(face, true);
      drawNetMatch(ctx, op, p.points, paper);
    }
  } else if (op.mode === 'base') {
    const n = op.spacing;
    const { toScreen } = grid(box, n);
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1;
    for (let i = -n; i <= n; i += 0.5) {
      ctx.globalAlpha = Number.isInteger(i) ? 0.16 : 0.065;
      path([toScreen([-n, i]), toScreen([n, i])]);
      path([toScreen([i, -n]), toScreen([i, n])]);
    }
    ctx.globalAlpha = 1;
    ctx.lineWidth = 2;
    ctx.strokeStyle = accent;
    const ps = op.points.map(toScreen);
    path(ps, ps.length >= 3);
    const sheet = sheetOf(op.points);
    if (sheet)
      for (const [a, b] of edgesOf(sheet))
        if (Math.abs(a - b) !== 1 && Math.abs(a - b) !== ps.length - 1)
          path([ps[a], ps[b]]);
    for (const [i, q] of ps.entries()) {
      dot(q, 5, paper);
      ctx.fillStyle = ink;
      ctx.fillText(LETTERS[i], q[0], q[1] - 9);
    }
  } else if (op.mode === 'shade') {
    const sites = shadeSites(source, op);
    const ps = sites.map((site) =>
      modelPoint(source, p, locationOf(source, site))
    );
    path(ps, validRegion(source, sites));
    if (op.region) {
      for (const [a, b] of edgesOf(source))
        dot(mid(p.points[a], p.points[b]), 4, paper);
      for (const q of ps) dot(q, 5, accent);
    }
  } else if (op.mode === 'cut' && op.parallel && !op.result) {
    const slice = cutResult(source, op);
    ctx.strokeStyle = 'transparent';
    path(
      source.faces[op.parallel.face].map((id) => p.points[id]),
      true
    );
    if (slice) {
      ctx.strokeStyle = accent;
      ctx.lineWidth = 3;
      path(
        slice.section.vertices.map((q) => modelPoint(source, p, q)),
        true
      );
    }
  } else if ((op.mode === 'cut' || op.mode === 'crease') && !op.result) {
    const pos = (q: Vec3) => modelPoint(source, p, q);
    const section =
      op.mode === 'cut' ? sliceSolid(source, op.sites)?.section : null;
    if (section) path(section.vertices.map(pos), true);
    else path(op.sites.map((site) => pos(cutPoint(source, site))));
    for (const [a, b] of edgesOf(source))
      dot(mid(p.points[a], p.points[b]), 4, paper);
    for (const [i, site] of op.sites.entries()) {
      const q = pos(cutPoint(source, site));
      dot(q, 9, accent);
      ctx.fillStyle = '#fff';
      ctx.fillText(String(i + 1), q[0], q[1] + 4);
    }
  } else if (op.mode === 'raise') {
    if (!op.base) {
      const face = op.sheet.faces[op.face];
      const start = op.sheet.vertices.length;
      const inset =
        Number(op.footprint) < 100 &&
        p.form[0].kind === 'surface' &&
        p.form[0].vertices.length > start;
      path(
        face.map((id, i) => p.points[inset ? start + i : id]),
        true
      );
    }
    for (const handle of raiseHandles(op, p)) {
      const base = handle.key === 'position';
      ctx.strokeStyle = base ? accent : paper;
      ctx.lineWidth = base ? 3 : 2;
      dot(handle.at, 7, base ? paper : accent);
    }
  } else if (op.mode === 'fold') {
    const h = op.hinges[op.selected];
    path(
      op.sheet.faces[h.face].map((i) => p.points[i]),
      true
    );
    ctx.lineWidth = 4;
    path(h.edge.map((i) => p.points[i]));
  } else if (op.mode === 'cut' && op.result === 'outline') {
    const slice = cutResult(source, op);
    if (slice) {
      ctx.lineWidth = 3;
      path(
        slice.section.vertices.map((q) => modelPoint(source, p, q)),
        true
      );
    }
  } else if (op.mode === 'cut' && op.result !== 'section') {
    const result = p.form[0];
    if (result.kind === 'surface')
      path(
        result.faces[0].map((i) => p.points[i]),
        true
      );
  }
  ctx.restore();
}

type Commands = {
  refresh: () => void;
  cancel: () => void;
  apply: (shape: Surface, keep: boolean) => void;
  markRegion: (
    points: PointRef[],
    style: 'fill' | 'outline' | 'both',
    label?: SectionLabel
  ) => void;
  marked: boolean;
};
export function constructionPanel(draft: Draft, cmd: Commands) {
  const { source, op } = draft;
  const next = outcome(draft);
  const edit = (fn: () => void) => () => {
    fn();
    cmd.refresh();
  };
  const change = (to: Operation) => {
    draft.op = to;
    cmd.refresh();
  };
  const action = (
    text: string,
    run: () => void,
    disabled = false,
    primary = false
  ) =>
    html`<button type="button" ?data-primary=${primary} ?disabled=${disabled} @click=${run}>${text}</button>`;
  const apply = () =>
    action(
      m.action_apply(),
      () => {
        if (next) cmd.apply(next, keepMarks(op));
      },
      !next,
      true
    );
  const note = (text: string) =>
    html`<div class="capy-reshape-hint" role="status">${text}</div>`;
  const cancel = action(m.action_cancel(), cmd.cancel);
  const actions = (...buttons: ReturnType<typeof action>[]) =>
    html`<div class="capy-build-actions">${buttons}</div>`;
  const number = (
    label: string,
    value: string,
    set: (v: string) => void,
    min: number,
    max: number,
    step: number | 'any',
    invalid?: string
  ) =>
    numberField({
      ariaLabel: label,
      invalid,
      max,
      min,
      onInput: (typed) => {
        set(typed);
        cmd.refresh();
      },
      step,
      value,
    });
  const input = (...args: Parameters<typeof number>) =>
    html`<label><span>${args[0]}</span>${number(...args)}</label>`;
  const invalid = note(m.drawing_board_build_invalid());
  const body = () => {
    switch (op.mode) {
      case 'net':
        return html`${netPanel(op, cmd.refresh)}${actions(cancel, apply())}`;
      case 'shade': {
        const sites = shadeSites(source, op);
        const valid = validRegion(source, sites);
        const names = (ids: number[]) => ids.map((i) => op.labels[i]).join('');
        const options = sitesOf(source);
        return html`
        ${actions(
          action(
            m.drawing_board_shade_face(),
            edit(() => {
              op.region = undefined;
            }),
            false,
            !op.region
          ),
          action(
            m.drawing_board_shade_region(),
            edit(() => {
              op.region ??= [];
            }),
            false,
            !!op.region
          )
        )}
        ${
          op.region
            ? html`
          ${note(sites.length >= 3 && !valid ? m.drawing_board_shade_invalid() : '')}
          <div class="capy-build-actions">${sites.map(({ a, b, t }, i) =>
            action(
              (a === b
                ? op.labels[a]
                : m.drawing_board_build_edge_at({
                    edge: names([a, b]),
                    percent: rounded(t * 100),
                  })) + ' ×',
              edit(() => sites.splice(i, 1))
            )
          )}</div>
          ${
            sites.length < maxRegion
              ? selectField({
                  ariaLabel: m.drawing_board_build_choose(),
                  onChange: (value) => {
                    pickSite(sites, options[Number(value)], maxRegion);
                    cmd.refresh();
                  },
                  options: options.map(({ a, b }, i) => ({
                    label:
                      a === b
                        ? op.labels[a]
                        : m.drawing_board_build_edge_at({
                            edge: names([a, b]),
                            percent: '50',
                          }),
                    value: String(i),
                  })),
                  placeholder: m.drawing_board_build_choose(),
                  value: '',
                })
              : nothing
          }
        `
            : selectField({
                ariaLabel: m.drawing_board_shade_face(),
                onChange: (value) => {
                  op.face = Number(value);
                  cmd.refresh();
                },
                options: source.faces.map((face, i) => ({
                  label: names(face),
                  value: String(i),
                })),
                value: String(op.face),
              })
        }
        ${actions(
          cancel,
          action(
            m.action_apply(),
            () => cmd.markRegion(sites.map(siteRef), 'fill'),
            !valid,
            true
          )
        )}`;
      }
      case 'base':
        return html`
    <label><span>${m.drawing_board_build_grid()}</span>${selectField({
      ariaLabel: m.drawing_board_build_grid(),
      onChange: (value) => {
        op.spacing = Number(value);
        cmd.refresh();
      },
      options: [5, 10, 20].map((n) => ({
        disabled: op.points.some((pt) => pt.some((v) => Math.abs(v) > n)),
        label: `${2 * n} × ${2 * n}`,
        value: String(n),
      })),
      value: String(op.spacing),
    })}</label>
    ${note(op.points.length >= 3 && !next ? m.drawing_board_build_base_error() : next && next.faces.length > 1 ? m.drawing_board_build_panels() : '')}
    ${actions(
      action(
        m.drawing_board_build_prism(),
        () => next && change(beginRaise(next, 0, 'prism', op)),
        !next
      ),
      action(
        m.drawing_board_build_pyramid(),
        () => next && change(beginRaise(next, 0, 'pyramid', op)),
        !next
      ),
      action(
        m.drawing_board_build_sheet(),
        () => next && cmd.apply(next, false),
        !next
      )
    )}
    ${actions(
      cancel,
      action(
        m.drawing_board_build_undo(),
        edit(() => op.points.pop()),
        !op.points.length
      )
    )}
    ${note(m.drawing_board_build_base_warn())}`;
      case 'raise': {
        const face = op.base ? [0, 1] : op.sheet.faces[op.face];
        const edge = letters(face.slice(0, 2));
        const inset =
          !op.base && Number(op.footprint) > 0 && Number(op.footprint) < 100;
        const along = m.drawing_board_build_along({ edge });
        const across = m.drawing_board_build_across({ edge });
        const offsets = (label: string, values: Displacement) => html`
          <div role="group" aria-label=${label} class="capy-build-offset">
            <span>${label}</span>
            ${number(
              along,
              values[0],
              (v) => {
                values[0] = v;
              },
              -40,
              40,
              0.5
            )}
            ${number(
              across,
              values[1],
              (v) => {
                values[1] = v;
              },
              -40,
              40,
              0.5
            )}
          </div>`;
        const shiftLabel =
          op.kind === 'pyramid'
            ? m.drawing_board_build_apex_offset()
            : m.drawing_board_build_top_offset();
        return html`
    ${
      op.base
        ? nothing
        : html`
      <label><strong>${m.drawing_board_solid_attach()}</strong>
      ${selectField({
        ariaLabel: m.drawing_board_solid_base_face(),
        onChange: (value) => {
          op.face = Number(value);
          cmd.refresh();
        },
        options: op.sheet.faces.map((face, index) => ({
          label: letters(face),
          value: String(index),
        })),
        value: String(op.face),
      })}</label>`
    }
    ${actions(
      action(
        m.drawing_board_build_prism(),
        edit(() => {
          op.kind = 'prism';
        }),
        false,
        op.kind === 'prism'
      ),
      action(
        m.drawing_board_build_pyramid(),
        edit(() => {
          op.kind = 'pyramid';
        }),
        false,
        op.kind === 'pyramid'
      )
    )}
    <div class="capy-solid-sizes">
    ${input(
      m.drawing_board_solid_height(),
      op.value,
      (v) => {
        op.value = v;
      },
      0,
      40,
      0.5
    )}
    ${
      op.base
        ? nothing
        : input(
            m.drawing_board_build_scale(),
            op.footprint,
            (v) => {
              op.footprint = v;
            },
            0,
            100,
            5
          )
    }
    </div>
    <div class="capy-build-offset" aria-hidden="true"><span></span><span>${along}</span><span>${across}</span></div>
    ${offsets(shiftLabel, op.shift)}
    ${inset ? offsets(m.drawing_board_build_base_offset(), op.position) : nothing}
    ${note(!op.value || next ? '' : inset ? m.drawing_board_build_inset_error() : m.drawing_board_build_invalid())}
    ${
      op.base
        ? action(m.drawing_board_build_adjust(), () => {
            if (op.base) change(op.base);
          })
        : nothing
    }
    ${actions(cancel, apply())}`;
      }
      case 'fold':
        return html`
    ${selectField({
      ariaLabel: m.drawing_board_build_fold(),
      onChange: (value) =>
        change(beginFold(op.sheet, Number(value), op.crease)),
      options: op.hinges.map((h, i) => ({
        label: m.drawing_board_build_hinge({
          edge: letters(h.edge),
          face: letters(op.sheet.faces[h.face]),
        }),
        value: String(i),
      })),
      value: String(op.selected),
    })}
    ${input(
      m.drawing_board_build_angle(),
      op.value,
      (v) => {
        op.value = v;
      },
      -180,
      180,
      1
    )}
    <input class="capy-fold-range" aria-label=${m.drawing_board_build_angle()} type="range" min="-179" max="179" step="1" .value=${live(op.value)} @input=${(
      e: Event
    ) => {
      op.value = (e.target as HTMLInputElement).value;
      cmd.refresh();
    }}/>
    ${note(op.value && !next ? m.drawing_board_build_invalid() : '')}
    ${
      op.crease
        ? action(m.drawing_board_build_points(), () => {
            if (op.crease) change(op.crease);
          })
        : nothing
    }
    ${actions(cancel, apply())}`;
      case 'cut':
      case 'crease': {
        const cutting = op.mode === 'cut';
        const labels = cutting && op.labels ? op.labels : LETTERS;
        const edgeName = ({ a, b }: Site) => labels[a] + labels[b];
        const name = (p: CutSite) =>
          'face' in p
            ? m.drawing_board_build_face_point({ number: p.face + 1 })
            : p.a === p.b
              ? labels[p.a]
              : m.drawing_board_build_edge_at({
                  edge: edgeName(p),
                  percent: rounded(p.t * 100),
                });
        const parallel = cutting ? op.parallel : undefined;
        const full = !!parallel || op.sites.length === pickCount(op);
        const sliced = cutting && full ? cutResult(source, op) : null;
        if (op.result && sliced) {
          const choice = (key: NonNullable<Pick['result']>, text: string) =>
            html`<button type="button" aria-pressed=${op.result === key} ?disabled=${!sliced[key]} @click=${edit(
              () => {
                op.result = key;
              }
            )}>${text}</button>`;
          const section = sliced.section;
          return html`
      ${actions(choice('outline', m.drawing_board_build_outline()), choice('section', m.drawing_board_build_section()))}
      ${
        parallel
          ? actions(
              choice('negative', m.drawing_board_slice_near()),
              choice('positive', m.drawing_board_slice_far())
            )
          : actions(
              choice('positive', m.drawing_board_build_side_a()),
              choice('negative', m.drawing_board_build_side_b())
            )
      }
      ${
        op.result === 'outline'
          ? selectField({
              ariaLabel: m.drawing_board_section_measure(),
              onChange: (value) => {
                op.measure =
                  value === 'area' || value === 'distance' ? value : undefined;
                cmd.refresh();
              },
              options: [
                { label: m.drawing_board_measure_none(), value: '' },
                {
                  label: `${m.drawing_board_measure_area()} · ${measurementText('area', areaOf(section, section.faces[0]))}`,
                  value: 'area',
                },
                ...(parallel
                  ? [
                      {
                        label: `${m.drawing_board_measure_distance()} · ${measurementText('distance', cutValues(source, parallel).height)}`,
                        value: 'distance',
                      },
                    ]
                  : []),
              ],
              value: op.measure ?? '',
            })
          : nothing
      }
      <div class="capy-build-actions">
      ${
        op.result === 'outline'
          ? html`<label><span>${m.drawing_board_shade_section()}</span><input type="checkbox" .checked=${!!op.shaded} @change=${edit(
              () => {
                op.shaded = !op.shaded;
              }
            )}/></label>`
          : op.result === 'section'
            ? nothing
            : html`<label><span>${m.drawing_board_cutaway()}</span><input type="checkbox" .checked=${!!op.dotted} @change=${edit(
                () => {
                  op.dotted = !op.dotted;
                }
              )}/></label>`
      }
      ${action(
        parallel
          ? m.drawing_board_slice_adjust()
          : m.drawing_board_build_points(),
        edit(() => {
          op.result = undefined;
        })
      )}
      </div>
      ${actions(cancel, op.result === 'outline' ? action(m.action_apply(), () => cmd.markRegion(sliced.outline, op.shaded ? 'both' : 'outline', sectionLabel(op)), false, true) : apply())}`;
        }
        const controls = actions(
          cancel,
          cutting
            ? action(
                m.drawing_board_build_preview(),
                edit(() => {
                  op.result = 'outline';
                }),
                !sliced,
                true
              )
            : action(
                m.drawing_board_build_next(),
                () => next && change(beginFold(next, 0, op)),
                !next,
                true
              )
        );
        const methods = cutting
          ? html`<div class="capy-build-actions" role="group" aria-label=${m.drawing_board_build_cross_section()}>
        <button type="button" aria-pressed=${!parallel} @click=${edit(() => {
          op.parallel = undefined;
          if (op.measure === 'distance') op.measure = undefined;
        })}>${m.drawing_board_slice_points()}</button>
        <button type="button" aria-pressed=${!!parallel} @click=${edit(() => {
          op.parallel ??= { face: 0, unit: 'percent', value: '50' };
        })}>${m.drawing_board_slice_parallel()}</button>
      </div>`
          : nothing;
        if (parallel) {
          const { depth, height, percent } = cutValues(source, parallel);
          const set = (unit: Parallel['unit']) => (value: string) => {
            parallel.value = value;
            parallel.unit = unit;
          };
          const current = (unit: Parallel['unit'], value: number) =>
            unit === parallel.unit
              ? parallel.value
              : parallel.value && Number.isFinite(value)
                ? rounded(value)
                : '';
          const total = { height: rounded(depth) };
          return html`
          ${methods}
          <label><span>${m.drawing_board_net_base()}</span>
          ${selectField({
            ariaLabel: m.drawing_board_net_base(),
            onChange: (value) => {
              parallel.face = Number(value);
              cmd.refresh();
            },
            options: source.faces.map((face, i) => ({
              label: face.map((v) => labels[v]).join(''),
              value: String(i),
            })),
            value: String(parallel.face),
          })}</label>
          <div class="capy-solid-sizes">
           ${input(m.drawing_board_solid_height(), current('height', height), set('height'), 0, depth, 'any', m.drawing_board_slice_invalid(total))}
           ${input(m.drawing_board_slice_percentage(), current('percent', percent), set('percent'), 0, 100, 'any', m.drawing_board_slice_invalid(total))}
          </div>
          <input type="range" class="capy-fold-range" aria-label=${m.drawing_board_slice_position()} min="1" max="99" step="1" .value=${live(String(Math.round(percent)))} @input=${(
            e: Event
          ) => {
            set('percent')((e.target as HTMLInputElement).value);
            cmd.refresh();
          }}/>
          ${sliced ? note(m.drawing_board_slice_help(total)) : height > 0 && height < depth ? invalid : note(m.drawing_board_slice_invalid(total))}
          ${controls}`;
        }
        const sites = sitesOf(source);
        return html`
      ${methods}
      ${Array.from({ length: pickCount(op) }, (_, i) => {
        const site = op.sites[i];
        const edge = site && 'a' in site && site.a !== site.b ? site : null;
        return html`<div class="capy-build-actions capy-slice-row">
         <span data-picked=${!!site}>${i + 1}</span>
         ${
           site
             ? html`<button type="button" @click=${edit(() => op.sites.splice(i, 1))}>${edge ? edgeName(edge) : name(site)} ×</button>`
             : i === op.sites.length
               ? selectField({
                   ariaLabel: m.drawing_board_build_choose(),
                   onChange: (value) => {
                     pickSite(op.sites, sites[Number(value)], pickCount(op));
                     cmd.refresh();
                   },
                   options: sites.map((site, n) => ({
                     label: name(site),
                     value: String(n),
                   })),
                   placeholder: m.drawing_board_build_choose(),
                   value: '',
                 })
               : html`<span class="capy-slice-wait">${m.drawing_board_build_choose()}</span>`
}
         ${
           edge
             ? html`<label>${number(
                 m.drawing_board_build_percent({ edge: edgeName(edge) }),
                 edge.t ? rounded(edge.t * 100) : '',
                 (v) => {
                   edge.t = Number(v) / 100;
                 },
                 1,
                 99,
                 1
               )}%</label>`
             : nothing
}
         </div>`;
      })}
      ${full && !(cutting ? sliced : next) ? note(cutting ? m.drawing_board_build_cut_error() : m.drawing_board_build_crease_error()) : nothing}
      ${controls}
    `;
      }
    }
  };
  const title = {
    base: m.drawing_board_build_draw,
    crease: m.drawing_board_build_fold,
    cut: m.drawing_board_build_cross_section,
    fold: m.drawing_board_build_fold,
    net: m.drawing_board_net,
    raise: m.drawing_board_build_raise,
    shade: m.drawing_board_shade,
  }[op.mode];
  return html`<div class="capy-solid-panel capy-reshape capy-build" ?data-net=${op.mode === 'net'} ?data-slice=${op.mode === 'cut' || op.mode === 'shade'}>${op.mode === 'net' || (op.mode === 'cut' && !op.result) || (op.mode === 'raise' && !op.base) ? nothing : html`<strong>${title()}</strong>`}${body()}${cmd.marked && !keepMarks(op) ? note(m.drawing_board_build_marks()) : nothing}</div>`;
}
