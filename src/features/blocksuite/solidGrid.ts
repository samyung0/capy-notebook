import { edgesOf } from '@/features/solid/construction';
import {
  type Box,
  clearOfEdges,
  type Projection,
  turned,
  unturned,
} from '@/features/solid/figure';
import type { Vec, Vec3 } from '@/features/solid/mesh';
import { axes } from '@/features/solid/moveSurface';
import type { SheetPlane } from '@/features/solid/solidView';
import type { Surface } from '@/features/solid/surface';
import { modelPoint } from './solidConstruction';

const gap = (pixels: number) => {
  const power = 10 ** Math.floor(Math.log10(pixels));
  return (
    (pixels <= power
      ? 1
      : pixels <= 2 * power
        ? 2
        : pixels <= 5 * power
          ? 5
          : 10) * power
  );
};
const offset = ([x, y]: Vec, [u, v]: Vec, k: number): Vec => [
  x + k * u,
  y + k * v,
];
const length = ([x, y]: Vec) => Math.hypot(x, y);
const cross = ([x, y]: Vec, [u, v]: Vec) => x * v - y * u;

/** Draw in CSS pixels. Project lines, rather than stretching a grid texture,
 * so strokes stay thin and ticks readable at every zoom and turn. */
export function drawGrid(
  ctx: CanvasRenderingContext2D,
  p: Projection,
  s: Surface,
  plane: SheetPlane | null,
  ink: string,
  paper: string,
  moving: boolean,
  room: Box
) {
  if (!p.scale) return;
  const width = ctx.canvas.width / ctx.getTransform().a;
  const height = ctx.canvas.height / ctx.getTransform().a;
  const origin = modelPoint(s, p, plane?.origin ?? [0, 0, 0]);
  const span = Math.hypot(width, height) + length(origin);
  const vector = (axis: Vec3): Vec => {
    const [x, y] = turned(axis, p.turn);
    return [x * p.scale, -y * p.scale];
  };
  const directions = (plane?.basis ?? axes).map(vector);
  const names = plane?.names ?? ['X', 'Y', 'Z'];
  const eye = unturned([0, 0, 1], p.turn).map(Math.abs);
  // Looking along the floor, use the upright plane facing the viewer.
  const [u, v] = plane
    ? directions
    : Math.abs(eye[1]) > 0.28
      ? [directions[0], directions[2]]
      : [eye[2] >= eye[0] ? directions[0] : directions[2], directions[1]];
  const separation = Math.abs(cross(u, v)) / Math.max(length(u), length(v), 1);
  const step = gap(23 / Math.max(separation, p.scale * 0.3));
  ctx.save();
  ctx.lineWidth = 1;
  ctx.strokeStyle = ink;
  const line = (a: Vec, b: Vec) => {
    ctx.moveTo(...a);
    ctx.lineTo(...b);
  };
  const through = (at: Vec, d: Vec) => {
    const k = span / length(d);
    line(offset(at, d, -k), offset(at, d, k));
  };
  if (separation > p.scale * 0.08) {
    ctx.globalAlpha = 0.11;
    ctx.beginPath();
    for (const [along, across] of [
      [u, v],
      [v, u],
    ]) {
      const normal: Vec = [-along[1] / length(along), along[0] / length(along)];
      const stride = (across[0] * normal[0] + across[1] * normal[1]) * step;
      const middle =
        ((width / 2 - origin[0]) * normal[0] +
          (height / 2 - origin[1]) * normal[1]) /
        stride;
      const reach = Math.min(
        160,
        Math.ceil(Math.hypot(width, height) / 2 / Math.abs(stride))
      );
      for (
        let i = Math.floor(middle) - reach;
        i <= Math.ceil(middle) + reach;
        i++
      )
        if (i) through(offset(origin, across, i * step), along);
    }
    ctx.stroke();
  }
  const used: Vec[] = [];
  const runs = edgesOf(s).map(([a, b]) => [p.points[a], p.points[b]]);
  const low = [room.x + 14, room.y + 14];
  const high = [room.x + room.w - 14, room.y + room.h - 14];
  const label = (at: Vec, text: string, bold = false) => {
    if (at.some((n, k) => n < low[k] || n > high[k])) return;
    if (!bold && !clearOfEdges(runs, at[0], at[1], text.length * 3 + 3)) return;
    if (
      used.some(
        ([x, y]) => Math.abs(x - at[0]) < 28 && Math.abs(y - at[1]) < 15
      )
    )
      return;
    used.push(at);
    ctx.globalAlpha = bold ? 0.92 : 0.73;
    ctx.font = bold ? 'bold 13px Arial, sans-serif' : '11px Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 3;
    ctx.strokeStyle = paper;
    ctx.strokeText(text, ...at);
    ctx.fillStyle = ink;
    ctx.fillText(text, ...at);
    ctx.lineWidth = 1;
    ctx.strokeStyle = ink;
  };
  for (const [i, d] of directions.entries()) {
    const size = length(d);
    if (size < p.scale * 0.15) continue;
    const dir: Vec = [d[0] / size, d[1] / size];
    const perp: Vec = [-dir[1], dir[0]];
    ctx.globalAlpha = 0.43;
    ctx.beginPath();
    through(origin, d);
    const end = Math.min(
      ...dir.map((n, j) =>
        Math.abs(n) < 1e-6
          ? Number.POSITIVE_INFINITY
          : ((n > 0 ? high[j] - 3 : low[j] + 3) - origin[j]) / n
      )
    );
    const tip = offset(origin, dir, end);
    if (end > 14) {
      for (const sign of [-1, 1])
        line(tip, offset(offset(tip, dir, -8), perp, sign * 4));
    }
    const interval = step * size < 26 ? gap(32 / size) : step;
    const count = Math.min(256, Math.ceil(span / (size * interval)));
    for (let k = -count; k <= count; k++) {
      const point = offset(origin, d, k * interval);
      line(offset(point, perp, -3), offset(point, perp, 3));
    }
    ctx.stroke();
    if (moving) continue;
    if (end > 14) {
      const pos = offset(offset(tip, dir, -10), perp, 13);
      label(
        [
          Math.max(low[0], Math.min(high[0], pos[0])),
          Math.max(low[1], Math.min(high[1], pos[1])),
        ],
        names[i],
        true
      );
    }
    for (let k = -count; k <= count; k++)
      if (k)
        label(
          offset(offset(origin, d, k * interval), perp, 12),
          String(Number((k * interval).toPrecision(5)))
        );
  }
  if (!moving) label(offset(origin, [1, -1], 10), '0');
  ctx.restore();
}
