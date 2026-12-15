import {
  clearOfEdges,
  type Figure,
  type Projection,
  type Vec,
} from '@/features/solid/figure';
import { LETTERS } from '@/features/solid/mesh';
import { type Selection, selectedIndices } from '@/features/solid/moveSurface';
import { type SheetPlane, sheetValues } from '@/features/solid/solidView';
import type { Surface } from '@/features/solid/surface';

const accent = '#7557df';
const distance = ([x, y]: Vec, [u, v]: Vec) => Math.hypot(x - u, y - v);
export const rounded = (n: number) => String(Number(n.toFixed(3)));

function centreOf(s: Surface, sel: Selection, p: Projection) {
  const ids = selectedIndices(s, sel);
  const centre: Vec = [0, 0];
  for (const i of ids) {
    centre[0] += p.points[i][0] / ids.length;
    centre[1] += p.points[i][1] / ids.length;
  }
  return centre;
}

export function handleAt(
  s: Surface,
  sel: Selection,
  p: Projection,
  at: Vec,
  free = false
) {
  let hit: Selection | undefined;
  let best = 16;
  const test = (spot: Vec, selection: Selection) => {
    const d = distance(spot, at);
    if (d < best) {
      best = d;
      hit = selection;
    }
  };
  if ((sel.kind !== 'edge' || free) && sel.kind !== 'vertex')
    test(centreOf(s, sel, p), sel);
  for (let i = 0; i < s.vertices.length; i++)
    test(p.points[i], { index: i, kind: 'vertex' });
  return hit;
}

export function drawHandles(
  ctx: CanvasRenderingContext2D,
  s: Surface,
  sel: Selection,
  p: Projection,
  figure: Figure,
  coordinates: boolean,
  plane: SheetPlane | null,
  paper: string,
  ink: string,
  free = false
) {
  const centre = centreOf(s, sel, p);
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  if (sel.kind === 'face') {
    ctx.beginPath();
    for (const i of s.faces[sel.index]) ctx.lineTo(...p.points[i]);
    ctx.closePath();
    ctx.fillStyle = 'rgba(117,87,223,0.15)';
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = accent;
    ctx.stroke();
  }
  if (sel.kind === 'edge') {
    const [a, b] = selectedIndices(s, sel);
    ctx.beginPath();
    ctx.moveTo(...p.points[a]);
    ctx.lineTo(...p.points[b]);
    ctx.lineWidth = 3;
    ctx.strokeStyle = accent;
    ctx.stroke();
  }
  const disc = ([x, y]: Vec, r: number, fill: string, stroke: string) => {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = stroke;
    ctx.stroke();
  };
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < s.vertices.length; i++)
    disc(p.points[i], 4.5, paper, accent);
  const active = selectedIndices(s, sel);
  if (sel.kind === 'vertex') {
    for (const i of active) disc(p.points[i], 7, accent, paper);
  } else if (sel.kind === 'face' || free) disc(centre, 7, accent, paper);
  const placed = [{ at: centre, w: 7 }];
  const { a } = ctx.getTransform();
  const width = ctx.canvas.width / a;
  const height = ctx.canvas.height / a;
  ctx.font = '13px Arial, sans-serif';
  const runs = figure.edges.concat(figure.hidden);
  const names = figure.names.filter((n) => n.corner);
  for (const name of names) {
    const i = name.corner?.corner;
    if (i === undefined) continue;
    const [x, y] = p.points[i];
    const text = coordinates
      ? LETTERS[i] +
        ' (' +
        (plane ? sheetValues(plane, s.vertices[i]) : s.vertices[i])
          .map(rounded)
          .join(', ') +
        ')'
      : LETTERS[i];
    const w = ctx.measureText(text).width / 2 + 4;
    const signs = [name.at[0] < x ? -1 : 1, name.at[1] < y ? -1 : 1];
    const candidates: Vec[] = [];
    for (const dy of [signs[1], -signs[1]])
      for (const dx of [signs[0], -signs[0]]) {
        candidates.push([x + dx * (w + 5), y + dy * 15]);
      }
    const clamp = ([u, v]: Vec): Vec => [
      Math.max(w + 3, Math.min(width - w - 3, u)),
      Math.max(12, Math.min(height - 12, v)),
    ];
    for (const gap of [23, 43, 63])
      for (const dy of [signs[1], -signs[1]]) {
        for (const dx of [0, -1, 1])
          candidates.push(clamp([x + dx * (w + 6), y + gap * dy]));
      }
    const free = ([u, v]: Vec) =>
      u >= w + 3 &&
      u + w + 3 <= width &&
      v >= 12 &&
      v <= height - 12 &&
      placed.every(
        (other) =>
          Math.abs(other.at[0] - u) > other.w + w ||
          Math.abs(other.at[1] - v) > 22
      ) &&
      s.vertices.every(
        (_, j) =>
          Math.abs(p.points[j][0] - u) > w + 6 ||
          Math.abs(p.points[j][1] - v) > 15
      );
    if (!coordinates) candidates.unshift(name.at);
    const at =
      candidates.find((v) => free(v) && clearOfEdges(runs, v[0], v[1], w)) ??
      candidates.find(free) ??
      clamp(candidates[0]);
    placed.push({ at, w });
    ctx.fillStyle = paper;
    ctx.beginPath();
    ctx.roundRect(at[0] - w, at[1] - 9, w * 2, 18, 4);
    ctx.fill();
    ctx.fillStyle = sel.kind === 'vertex' && active.includes(i) ? accent : ink;
    ctx.fillText(text, at[0], at[1] + 0.5);
  }
  ctx.restore();
}
