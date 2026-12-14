import { html, nothing, svg } from 'lit';
import { guard } from 'lit/directives/guard.js';
import { live } from 'lit/directives/live.js';
import { NEAR, offLine } from '@/features/solid/catch';
import { type Edge, edgesOf } from '@/features/solid/construction';
import {
  type Box,
  DEFAULT_TURN,
  type Turn,
  turned,
} from '@/features/solid/figure';
import {
  edgeKey,
  LETTERS,
  mul,
  netOrigins,
  samePlace,
  type Vec,
} from '@/features/solid/mesh';
import { fitsNet, type Layout, netLayouts } from '@/features/solid/net';
import type { Surface } from '@/features/solid/surface';
import { m } from '@/i18n';
import { selectField } from './solidFields';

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
  originalLetters: boolean;
  seams: Edge[][];
  pinned?: Edge[];
  hover?: Vec;
  playback?: { from: number; started: number };
  direction: 1 | -1;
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
    direction: open === 100 ? -1 : 1,
    labels: saved
      ? (saved.labels ?? [...LETTERS].slice(0, closed.vertices.length))
      : labels,
    mode: 'net',
    open,
    original: saved && matches ? choices[selected] : undefined,
    originalLetters: saved?.showLabels === true,
    preview: matches ? pose : source,
    seams: [],
    selected,
  };
  if (matches) prepareLayout(op);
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
  prepareLayout(op);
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
// Group the two copies of each cut by their original endpoints. Keep their
// direction consistent so the filled ends meet when the solid closes.
export function cutPairs(sheet: Surface): Edge[][] {
  if (!sheet.net) return [];
  const ids = netOrigins(sheet.faces, sheet.net.faces);
  if (!ids) return [];
  const pairs = new Map<string, Edge[]>();
  for (const [a, b] of edgesOf(sheet)) {
    const key = edgeKey(ids[a], ids[b]);
    const pair = pairs.get(key) ?? [];
    pair.push(ids[a] < ids[b] ? [a, b] : [b, a]);
    pairs.set(key, pair);
  }
  return [...pairs.values()].filter((pair) => pair.length === 2);
}

function atEdge(op: Net, points: Vec[], at: Vec) {
  if (!op.open || op.blocked) return;
  let nearest = NEAR;
  let hit: Edge[] | undefined;
  for (const pair of op.seams) {
    for (const [a, b] of pair) {
      const { off } = offLine(at, [points[a], points[b]]);
      if (off >= nearest) continue;
      nearest = off;
      hit = pair;
    }
  }
  return hit;
}

export function pinNetEdge(op: Net, points: Vec[], at: Vec) {
  const hit = atEdge(op, points, at);
  op.pinned = hit === op.pinned ? undefined : hit;
  op.hover = undefined;
  return !!hit;
}
export function drawNetMatch(
  ctx: CanvasRenderingContext2D,
  op: Net,
  points: Vec[],
  paper: string
) {
  if (!op.open || op.blocked) return;
  const pair = (op.hover && atEdge(op, points, op.hover)) ?? op.pinned;
  if (!pair) return;
  ctx.lineCap = 'round';
  for (const [a, b] of pair) {
    ctx.beginPath();
    ctx.moveTo(...points[a]);
    ctx.lineTo(...points[b]);
    ctx.strokeStyle = paper;
    ctx.lineWidth = 6;
    ctx.stroke();
    ctx.strokeStyle = '#9675ff';
    ctx.lineWidth = 3.5;
    ctx.stroke();
    for (const end of [a, b]) {
      ctx.beginPath();
      ctx.arc(...points[end], 4, 0, 2 * Math.PI);
      ctx.fillStyle = end === a ? ctx.strokeStyle : paper;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }
}

function prepareLayout(op: Net) {
  op.playback = undefined;
  op.pinned = undefined;
  op.hover = undefined;
  const flat = op.choices[op.selected]?.pose(100);
  op.seams = flat ? cutPairs(flat) : [];
  poseAt(op, op.open);
}

function poseAt(op: Net, open: number) {
  const pose = op.choices[op.selected]?.pose(open);
  if (pose?.net) {
    pose.net.labels = [...op.labels];
    pose.net.showLabels = op.originalLetters;
  }
  op.open = open;
  if (open === 100) op.direction = -1;
  if (open === 0) op.direction = 1;
  op.blocked = !pose;
  op.preview = pose ?? op.closed;
}

// The editor's existing animation frame owns playback, so leaving a draft
// or replacing the source can't keep a timer alive or write to the board.
export function advanceNet(op: Net, now: number) {
  if (!op.playback) return false;
  const { from, started } = op.playback;
  const next = Math.max(
    0,
    Math.min(100, from + op.direction * Math.floor((now - started) / 32))
  );
  if (next === op.open) return false;
  poseAt(op, next);
  if (next === 0 || next === 100 || op.blocked) op.playback = undefined;
  return true;
}

function silhouette(layout: Layout, base: number) {
  const flat = layout.pose(100);
  if (!flat) return nothing;
  const span = (axis: 0 | 1) =>
    Math.max(...flat.vertices.map((v) => Math.abs(v[axis])));
  const x = span(0),
    y = span(1);
  return svg`<svg aria-hidden="true" viewBox=${[-x, -y, 2 * x, 2 * y].join(' ')}>
    ${flat.faces.map(
      (face, i) =>
        svg`<polygon points=${face
          .map((id) => {
            const [u, v] = flat.vertices[id];
            return u + ',' + -v;
          })
          .join(
            ' '
          )} stroke="currentColor" stroke-width="1" fill="currentColor" fill-opacity=${i === base ? 0.75 : 0.12} vector-effect="non-scaling-stroke"/>`
    )}
  </svg>`;
}

export function netPanel(op: Net, refresh: () => void) {
  const faceName = (ids: number[]) => ids.map((i) => op.labels[i]).join('');
  const selectBase = (value: string) => {
    setNetBase(op, Number(value));
    refresh();
  };
  const show = (open: number) => {
    op.playback = undefined;
    poseAt(op, open);
    refresh();
  };
  if (!fitsNet(op.closed))
    return html`<div class="capy-reshape-hint" role="status">${m.drawing_board_net_large()}</div>`;
  return html`
  <div class="capy-reshape-head"><strong>${m.drawing_board_net()}</strong>
  <label>${m.drawing_board_net_original()}<input type="checkbox" .checked=${live(op.originalLetters)} @change=${(
    e: Event
  ) => {
    op.originalLetters = (e.target as HTMLInputElement).checked;
    if (op.preview.net && !op.blocked)
      op.preview.net.showLabels = op.originalLetters;
    refresh();
  }}/></label></div>
  <label><span>${m.drawing_board_net_base()}</span>
  ${selectField({
    ariaLabel: m.drawing_board_net_base(),
    onChange: selectBase,
    options: op.closed.faces.map((face, i) => ({
      label: faceName(face),
      value: String(i),
    })),
    value: String(op.base),
  })}</label>
  ${
    op.choices.length
      ? html`
  <div class="capy-build-actions capy-net-layouts" role="group" aria-label=${m.drawing_board_net_layout()}>
  ${guard([op.choices, op.selected], () =>
    op.choices.map((layout, i) => {
      const name = m.drawing_board_net_choice({ number: i + 1 });
      return html`<button type="button" title=${name} aria-label=${name} aria-pressed=${op.selected === i} @click=${() => {
        op.selected = i;
        prepareLayout(op);
        refresh();
      }}>${silhouette(layout, op.base)}</button>`;
    })
  )}
  </div>
  <label class="capy-net-progress"><span>${m.drawing_board_net_open()}</span>
    <input type="range" aria-label=${m.drawing_board_net_open()} class="capy-fold-range" min="0" max="100" step="1" .value=${live(String(op.open))} @input=${(e: Event) => show((e.target as HTMLInputElement).valueAsNumber)}/>
    <output>${op.open}%</output>
  </label>
  <div class="capy-build-actions">
  <button type="button" aria-pressed=${op.open === 0} @click=${() => {
    op.turn = undefined;
    show(0);
  }}>${m.drawing_board_net_closed()}</button>
  <button type="button" ?disabled=${op.blocked} @click=${() => {
    op.playback = op.playback
      ? undefined
      : { from: op.open, started: performance.now() };
    refresh();
  }}>${op.playback ? m.drawing_board_net_pause() : m.drawing_board_net_play()}</button>
  <button type="button" aria-pressed=${op.open === 100} @click=${() => {
    op.turn = undefined;
    show(100);
  }}>${m.drawing_board_net_flat()}</button>
  </div>`
      : nothing
  }
  <div class="capy-reshape-hint" role="status" ?data-blocked=${op.blocked}>${op.blocked ? m.drawing_board_net_error() : nothing}</div>`;
}
