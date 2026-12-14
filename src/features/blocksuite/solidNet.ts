import { html, nothing } from 'lit';
import { live } from 'lit/directives/live.js';
import {
  type Box,
  DEFAULT_TURN,
  type Turn,
  turned,
} from '@/features/solid/figure';
import { LETTERS, mul, samePlace, type Vec } from '@/features/solid/mesh';
import { fitsNet, type Layout, netLayouts } from '@/features/solid/net';
import type { Surface } from '@/features/solid/surface';
import { m } from '@/i18n';

export type Net = {
  mode: 'net';
  closed: Surface;
  base: number;
  choices: Layout[];
  selected: number;
  open: number;
  preview: Surface;
  labels: readonly string[];
  original?: Layout;
  turn?: Turn;
  blocked: boolean;
};

export function beginNet(
  source: Surface,
  labels: readonly string[],
  view: Turn
): Net {
  const saved = source.net;
  const closed: Surface = saved
    ? { faces: saved.faces, kind: 'surface', vertices: saved.vertices }
    : source;
  const base = saved ? saved.parents.findIndex((p, i) => p === i) : 0;
  const choices = netLayouts(closed, base);
  const selected = saved
    ? choices.findIndex((c) =>
        c.parents.every((p, i) => p === saved.parents[i])
      )
    : 0;
  const open = saved?.open ?? 100;
  const pose = choices[selected]?.pose(open);
  // Reject stale editor metadata instead of replacing a peer's newer vertices.
  const matches =
    !!pose &&
    (!saved ||
      (JSON.stringify(pose.faces) === JSON.stringify(source.faces) &&
        pose.vertices.length === source.vertices.length &&
        pose.vertices.every((p, i) => samePlace(p, source.vertices[i]))));
  const op: Net = {
    base,
    blocked: !matches,
    choices,
    closed,
    labels: saved ? [...LETTERS] : labels,
    mode: 'net',
    open,
    original: saved && matches ? choices[selected] : undefined,
    preview: matches ? pose : source,
    selected,
  };
  const automatic = netTurn(op);
  if (
    saved &&
    (Math.abs(automatic.pitch - view.pitch) > 1e-6 ||
      Math.abs(automatic.yaw - view.yaw) > 1e-6)
  )
    op.turn = view;
  return op;
}

export function setNetBase(op: Net, base: number) {
  if (base === op.base) return;
  op.base = base;
  op.choices = netLayouts(op.closed, base);
  op.selected = 0;
  poseAt(op, op.open);
}
export const netKeepsMarks = (op: Net) =>
  !!op.original &&
  op.open > 0 &&
  !op.blocked &&
  op.choices[op.selected].parents.every(
    (id, i) => id === op.original?.parents[i]
  );
export function netTurn(op: Net): Turn {
  if (op.turn) return op.turn;
  // Look straight at a flat sheet and progressively reveal depth as it closes.
  const k = 1 - op.open / 100;
  return { pitch: DEFAULT_TURN.pitch * k, yaw: DEFAULT_TURN.yaw * k };
}
export function netHold(op: Net, frame: Box) {
  const layout = op.choices[op.selected];
  if (!layout || op.blocked) return;
  const scale = Math.min(frame.w, frame.h) / (2 * layout.radius);
  const [x, y] = turned(mul(layout.centre, -1), netTurn(op));
  const at: Vec = [
    frame.x + frame.w / 2 + scale * x,
    frame.y + frame.h / 2 - scale * y,
  ];
  return { at, scale, vertex: op.preview.faces[op.base][0] };
}
function poseAt(op: Net, open: number) {
  op.open = open;
  const pose = op.choices[op.selected]?.pose(open);
  op.blocked = !pose;
  op.preview = pose ?? op.closed;
}

export function netPanel(op: Net, refresh: () => void) {
  const faceName = (ids: number[]) => ids.map((i) => op.labels[i]).join('');
  const selectBase = (e: Event) => {
    setNetBase(op, (e.target as HTMLSelectElement).selectedIndex);
    refresh();
  };
  const show = (open: number) => {
    poseAt(op, open);
    refresh();
  };
  if (!fitsNet(op.closed))
    return html`<div class="capy-reshape-hint" role="status">${m.drawing_board_net_large()}</div>`;
  return html`
 <label><span>${m.drawing_board_net_base()}</span>
 <select @change=${selectBase}>${op.closed.faces.map((face, i) => html`<option .selected=${live(i === op.base)}>${faceName(face)}</option>`)}</select></label>
 ${
   op.choices.length
     ? html`<label><span>${m.drawing_board_net_layout()}</span>
 <select @change=${(e: Event) => {
   op.selected = (e.target as HTMLSelectElement).selectedIndex;
   show(op.open);
 }}>
 ${op.choices.map((_, i) => html`<option .selected=${live(i === op.selected)}>${i + 1}</option>`)}</select></label>
 <div class="capy-reshape-head"><span>${m.drawing_board_net_open()}</span><output>${op.open}%</output></div>
 <input type="range" aria-label=${m.drawing_board_net_open()} class="capy-fold-range" min="0" max="100" step="1" .value=${live(String(op.open))} @input=${(e: Event) => show((e.target as HTMLInputElement).valueAsNumber)}/>
 <div class="capy-build-actions">
 <button type="button" aria-pressed=${op.open === 0} @click=${() => {
   op.turn = undefined;
   show(0);
 }}>${m.drawing_board_net_closed()}</button>
 <button type="button" aria-pressed=${op.open === 100} @click=${() => {
   op.turn = undefined;
   show(100);
 }}>${m.drawing_board_net_flat()}</button>
 </div>`
     : nothing
}
 <div class="capy-reshape-hint" role="status" ?data-blocked=${op.blocked}>${op.blocked ? m.drawing_board_net_error() : m.drawing_board_net_help()}</div>`;
}
