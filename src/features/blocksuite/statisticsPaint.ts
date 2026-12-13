import type { DrawContext } from '@/features/graph/draw';
import type { Frame } from '@/features/graph/model';
import type { Paper } from './boardData';
import type { Statistics } from './statisticsData';

const font = (size: number) => `${size}px Arial, sans-serif`;

// SVG folds adjacent and outside spaces. Preserve their printed widths in
// literal stem-and-leaf rows and keys, including a missing observation.
const foldingSpaces = /^ | (?= )| $/g;
const literal = (s: string) => s.replace(foldingSpaces, '\u00a0');

function line(
  ctx: DrawContext,
  x: number,
  y: number,
  endX: number,
  endY: number
) {
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(endX, endY);
  ctx.stroke();
}

/** Reserve the width of a digit per character at 15px, without measuring on each pan. */
const half = (value: number) => String(value).length * 4.25;

function box(ctx: DrawContext, paper: Paper, values: readonly number[]) {
  const x = (v: number) =>
    56 + (488 * (v - values[0])) / (values[4] - values[0]);
  const [low, q1, median, q3, high] = values.map(x);
  ctx.lineWidth = 2;
  ctx.strokeStyle = paper.ink;
  line(ctx, low, 150, q1, 150);
  line(ctx, q3, 150, high, 150);
  for (const end of [low, high]) line(ctx, end, 116, end, 184);
  if (q1 !== q3) {
    ctx.fillStyle = paper.minor;
    ctx.fillRect(q1, 84, q3 - q1, 132);
    ctx.strokeRect(q1, 84, q3 - q1, 132);
  }
  ctx.lineWidth = 3;
  line(ctx, median, 84, median, 216);

  // One tick per distinct value. Fan out crowded labels, first from the
  // left, then back from the right so even five long numbers stay inside.
  const ticks = [...new Set(values)];
  const labels: number[] = [];
  let edge = 8;
  for (const v of ticks) {
    const center = Math.max(x(v), edge + half(v));
    labels.push(center);
    edge = center + half(v) + 8;
  }
  edge = 592;
  for (let i = ticks.length - 1; i >= 0; i--) {
    labels[i] = Math.min(labels[i], edge - half(ticks[i]));
    edge = labels[i] - half(ticks[i]) - 8;
  }
  ctx.strokeStyle = paper.axis;
  ctx.lineWidth = 1.5;
  line(ctx, low, 252, high, 252);
  ctx.font = font(15);
  ctx.textAlign = 'center';
  ctx.fillStyle = paper.text;
  for (const [i, value] of ticks.entries()) {
    const at = x(value);
    line(ctx, at, 247, at, 258);
    if (at !== labels[i]) line(ctx, at, 258, labels[i], 277);
    ctx.fillText(String(value), labels[i], 292);
  }
}

function histogram(
  ctx: DrawContext,
  paper: Paper,
  {
    edges,
    frequencies,
    xLabel,
    yLabel,
  }: Extract<Statistics, { kind: 'histogram' }>
) {
  // Integer thousandths keep the widths of bins like [999999.999, 1000000]
  // exact. Density ticks in units of 10^-7 cover the smallest possible peak
  // (one observation across two million) without floating-point label noise.
  const milli = edges.map((v) => Math.round(v * 1000));
  const density = frequencies.map(
    (n, i) => (n * 1e10) / (milli[i + 1] - milli[i])
  );
  const peak = Math.max(...density);
  let unit = 1;
  while (unit * 60 < peak) unit *= 10;
  const step =
    unit *
    (peak <= 6 * unit ? 1 : peak <= 12 * unit ? 2 : peak <= 30 * unit ? 5 : 10);
  const count = Math.ceil(peak / step);
  const last = frequencies.length;
  const xs = milli.map(
    (v) => 108 + (436 * (v - milli[0])) / (milli[last] - milli[0])
  );
  const base = 270;
  ctx.font = font(15);
  ctx.textAlign = 'right';
  ctx.fillStyle = paper.number;
  ctx.strokeStyle = paper.rule;
  ctx.lineWidth = 1;
  for (let i = 0; i <= count; i++) {
    const y = base - (216 * i) / count;
    line(ctx, 108, y, 544, y);
    ctx.fillText(String((i * step) / 1e7), 98, y);
  }
  ctx.fillStyle = paper.major;
  ctx.strokeStyle = paper.ink;
  ctx.lineWidth = 1.75;
  for (const [i, d] of density.entries()) {
    if (!d) continue;
    const h = (216 * d) / (step * count);
    const w = xs[i + 1] - xs[i];
    ctx.fillRect(xs[i], base - h, w, h);
    ctx.strokeRect(xs[i], base - h, w, h);
  }
  ctx.strokeStyle = paper.axis;
  ctx.lineWidth = 1.5;
  line(ctx, 108, 54, 108, base);
  line(ctx, 108, base, 544, base);

  // Keep every boundary tick. Reserve the endpoints on the first row
  // and give nearby labels a second row before skipping any.
  ctx.textAlign = 'center';
  ctx.fillStyle = paper.number;
  const next = [0, 0];
  const stop = xs[last] - half(edges[last]) - 6;
  for (const [i, v] of edges.entries()) {
    const x = xs[i];
    line(ctx, x, base, x, base + 6);
    const row =
      i === last || (x - half(v) >= next[0] && x + half(v) <= stop) ? 0 : 1;
    if (x - half(v) < next[row]) continue;
    ctx.fillText(String(v), x, 289 + row * 18);
    next[row] = x + half(v) + 6;
  }
  ctx.font = font(17);
  ctx.fillStyle = paper.text;
  ctx.fillText(yLabel, 300, 24);
  ctx.fillText(xLabel, 300, 337);
}

function stemLeaf(
  ctx: DrawContext,
  paper: Paper,
  { rows, key }: Extract<Statistics, { kind: 'stemLeaf' }>
) {
  const pitch = Math.min(40, 288 / rows.length);
  const height = pitch * rows.length;
  const top = (360 - height - 48) / 2;
  const size = Math.min(24, Math.floor(pitch * 0.78));
  ctx.font = font(size);
  const width = (text: string) => ctx.measureText(text).width;
  const stems = Math.max(...rows.map((r) => width(r.stem)));
  const leaves = Math.max(...rows.map((r) => width(r.leaves)));
  const scale = Math.min(1, 520 / (stems + leaves));
  const split = 300 + ((stems - leaves) * scale) / 2;
  ctx.strokeStyle = paper.ink;
  ctx.lineWidth = 2;
  line(ctx, split, top, split, top + height);
  ctx.fillStyle = paper.text;
  ctx.font = font(Math.floor(size * scale));
  for (const [i, row] of rows.entries()) {
    const y = top + pitch * (i + 0.5);
    ctx.textAlign = 'right';
    ctx.fillText(literal(row.stem), split - 16, y);
    ctx.textAlign = 'left';
    ctx.fillText(literal(row.leaves), split + 16, y);
  }
  ctx.font = font(17);
  ctx.font = font(Math.floor(17 * Math.min(1, 552 / width(key))));
  ctx.textAlign = 'center';
  ctx.fillText(literal(key), 300, top + height + 32);
}

/** The same 600 × 360 plot as picture/src/kinds/statistics.rs, centered in the card. */
export function drawStatistics(
  ctx: DrawContext,
  frame: Frame,
  data: Statistics,
  paper: Paper
) {
  const { x, y, w, h } = frame;
  if (w <= 0 || h <= 0) return;
  ctx.save();
  ctx.fillStyle = paper.paper;
  ctx.fillRect(x, y, w, h);
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  const scale = Math.min(w / 600, h / 360);
  ctx.translate(x + (w - 600 * scale) / 2, y + (h - 360 * scale) / 2);
  ctx.scale(scale, scale);
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  switch (data.kind) {
    case 'box':
      box(ctx, paper, data.values);
      break;
    case 'histogram':
      histogram(ctx, paper, data);
      break;
    case 'stemLeaf':
      stemLeaf(ctx, paper, data);
      break;
  }
  ctx.restore();
  ctx.strokeStyle = paper.edge;
  ctx.lineWidth = 1;
  ctx.strokeRect(x, y, w, h);
  ctx.restore();
}
