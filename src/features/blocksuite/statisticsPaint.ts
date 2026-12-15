import { BOARD_CATALOG } from '@/api/board.generated';
import type { DrawContext } from '@/features/graph/draw';
import { hatchRegion } from '@/features/graph/hatch';
import type { Frame } from '@/features/graph/model';
import type { Paper } from './boardData';
import type { ExamAxis, Statistics } from './statisticsData';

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
const half = (label: string) => Array.from(label).length * 4.25;

function box(
  ctx: DrawContext,
  paper: Paper,
  data: Extract<Statistics, { kind: 'box' }>
) {
  const schematic = 'positions' in data;
  const points = schematic ? data.positions : data.values;
  const axis = schematic ? undefined : data.axis;
  const title = schematic ? data.axisLabel : axis?.label;
  ctx.font = font(17);
  const titleWidth =
    data.titleAtEnd && title ? ctx.measureText(title).width : 0;
  // Reserve the same room at the right of both the scale and the plot.
  const room = Math.min(188, Math.max(0, titleWidth - 30));
  const x = (v: number) => {
    if (schematic) return 56 + ((488 - room) * v) / 100;
    if (axis)
      return 108 + ((436 - room) * (v - axis.min)) / (axis.max - axis.min);
    return 56 + (488 * (v - points[0])) / (points[4] - points[0]);
  };
  if (axis) {
    // The scale is independent of the observations to be read from the box.
    ctx.fillStyle = paper.number;
    ctx.strokeStyle = paper.axis;
    ctx.lineWidth = 1;
    ctx.setLineDash([1, 4]);
    ctx.beginPath();
    ctx.moveTo(108, 54);
    ctx.lineTo(108, 275);
    gridAxis(ctx, axis, true, false, 436 - room);
    gridAxis(ctx, axis, true, true, 436 - room);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.lineWidth = 1.5;
    line(ctx, 103, 270, 549 - room, 270);
  }
  const [low, q1, median, q3, high] = points.map(x);
  if (title) {
    if (data.titleAtEnd) {
      ctx.font = font(Math.floor(17 * Math.min(1, (30 + room) / titleWidth)));
      ctx.fillStyle = paper.text;
      ctx.textAlign = 'left';
      ctx.fillText(title, axis ? 558 - room : high + 14, axis ? 270 : 252);
    } else if (axis) axisLabels(ctx, paper, title, '');
  }
  const top = data.shallowBox ? 120 : 84;
  const height = 2 * (150 - top);
  const cap = data.shallowBox ? 16 : 34;
  ctx.lineWidth = data.boldBox ? 3 : 2;
  ctx.strokeStyle = paper.ink;
  line(ctx, low, 150, q1, 150);
  line(ctx, q3, 150, high, 150);
  if (!data.noCaps)
    for (const end of [low, high]) line(ctx, end, 150 - cap, end, 150 + cap);
  if (q1 !== q3) {
    ctx.fillStyle = paper.minor;
    if (!data.noFill) ctx.fillRect(q1, top, q3 - q1, height);
    ctx.strokeRect(q1, top, q3 - q1, height);
  }
  ctx.lineWidth = data.boldBox ? 4 : 3;
  line(ctx, median, top, median, top + height);

  if (axis || (schematic && !data.labels)) return;
  // Spread crowded labels while keeping their ticks in the original positions.
  const ticks: { at: number; center: number; radius: number; text: string }[] =
    [];
  let edge = 8;
  for (const [i, v] of points.entries()) {
    if (!schematic && i > 0 && v === points[i - 1]) continue;
    const text = schematic ? data.labels?.[i] : String(v);
    if (!text) continue;
    const radius = half(text);
    const at = x(v);
    const center = Math.max(at, edge + radius);
    ticks.push({ at, center, radius, text });
    edge = center + radius + 8;
  }
  edge = 592;
  for (let i = ticks.length - 1; i >= 0; i--) {
    const tick = ticks[i];
    tick.center = Math.min(tick.center, edge - tick.radius);
    edge = tick.center - tick.radius - 8;
  }
  ctx.strokeStyle = paper.axis;
  ctx.lineWidth = 1.5;
  line(ctx, low, 252, high, 252);
  ctx.font = font(15);
  ctx.textAlign = 'center';
  ctx.fillStyle = paper.text;
  for (const { at, center, text } of ticks) {
    line(ctx, at, 247, at, 258);
    if (at !== center) line(ctx, at, 258, center, 277);
    ctx.fillText(literal(text), center, 292);
  }
  if (title && !data.titleAtEnd) axisLabels(ctx, paper, title, '');
}

function examBars(
  ctx: DrawContext,
  paper: Paper,
  data: Extract<Statistics, { kind: 'examBars' }>
) {
  const { bars, xLabel, yLabel, barWidth } = data;
  ctx.font = font(15);
  const longest = Math.max(
    ...bars.map((bar) => ctx.measureText(bar.category).width)
  );
  const angled = longest > 512 / bars.length - 3;
  // Reserve a strip below the bars and a left margin for the first name.
  // At 45 degrees adjacent baselines are pitch/sqrt(2) apart.
  const left = angled ? 74 : 44;
  const bottom = angled ? 230 : 270;
  const plotWidth = 556 - left;
  const pitch = plotWidth / bars.length;
  const size = angled
    ? Math.floor(Math.min(15, pitch * Math.SQRT1_2 - 2, (15 * 96) / longest))
    : 15;
  const width =
    barWidth === 'narrow'
      ? Math.min(52, pitch * 0.35)
      : barWidth === 'wide'
        ? Math.min(128, pitch * 0.85)
        : Math.min(88, pitch * 0.6);
  ctx.textAlign = 'center';
  ctx.fillStyle = paper.text;
  ctx.strokeStyle = paper.ink;
  ctx.lineWidth = 1.5;
  // Use one compound clip for all the bars, even at the row limit.
  ctx.beginPath();
  for (const [i, bar] of bars.entries()) {
    const x = left + (i + 0.5) * pitch;
    const h = ((bottom - 74) * bar.height) / 100;
    if (h > 0) ctx.rect(x - width / 2, bottom - h, width, h);
    ctx.font = font(size);
    if (angled) {
      ctx.save();
      ctx.translate(x + 3, bottom + 12);
      ctx.rotate(-Math.PI / 4);
      ctx.textAlign = 'right';
      ctx.fillText(literal(bar.category), 0, 0);
      ctx.restore();
    } else ctx.fillText(literal(bar.category), x, 291);
    if (bar.label) {
      ctx.font = font(15);
      const measured = ctx.measureText(bar.label).width;
      if (measured > pitch - 3)
        ctx.font = font(Math.floor((15 * (pitch - 3)) / measured));
      ctx.fillText(literal(bar.label), x, bottom - 15 - h);
    }
  }
  ctx.stroke();
  hatchRegion(ctx, { h: bottom - 74, w: plotWidth, x: left, y: 74 }, data);
  ctx.strokeRect(left, 42, plotWidth, bottom - 42);
  axisLabels(ctx, paper, xLabel, yLabel);
}

// A polygon joins class midpoints, including the empty end classes that
// close it on the axis. The cumulative curve instead passes
// through each upper boundary, starting at zero on the first lower edge.
function frequencyLine(
  ctx: DrawContext,
  paper: Paper,
  xs: number[],
  ys: number[],
  cumulative: boolean,
  straight?: boolean
) {
  const x = cumulative ? xs : ys.map((_, i) => (xs[i] + xs[i + 1]) / 2);
  ctx.strokeStyle = paper.ink;
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(x[0], ys[0]);
  if (cumulative && !straight) {
    // Use the shallower adjacent slope at each knot. Both controls stay
    // inside their interval, including a horizontal run of empty bins.
    const slopes = ys.slice(1).map((y, i) => (ys[i] - y) / (x[i + 1] - x[i]));
    let slope = slopes[0];
    for (const [i, current] of slopes.entries()) {
      const next = Math.min(current, slopes[i + 1] ?? current);
      const dx = (x[i + 1] - x[i]) / 3;
      ctx.bezierCurveTo(
        x[i] + dx,
        ys[i] - dx * slope,
        x[i + 1] - dx,
        ys[i + 1] + dx * next,
        x[i + 1],
        ys[i + 1]
      );
      slope = next;
    }
  } else {
    for (let i = 1; i < x.length; i++) ctx.lineTo(x[i], ys[i]);
  }
  ctx.stroke();
  ctx.fillStyle = paper.ink;
  for (const [i, y] of ys.entries()) {
    ctx.beginPath();
    ctx.arc(x[i], y, 3.5, 0, 2 * Math.PI);
    ctx.fill();
  }
}

/** Match the grouped plots' drawing area. Compute each position from its
 * index in thousandths so decimal ticks stay aligned at either extreme. */
function gridAxis(
  ctx: DrawContext,
  axis: ExamAxis,
  horizontal: boolean,
  major: boolean,
  width = 436
) {
  const lower = Math.round(axis.min * 1000);
  const step = Math.round(axis.step * 1000);
  const range = (Math.round(axis.max * 1000) - lower) * axis.divisions;
  const length = horizontal ? width : 216;
  const intervals = Math.ceil(range / step);
  // Also bound the paint loop for a live card before the board checks it.
  if (
    !(
      intervals >= 1 &&
      intervals <= BOARD_CATALOG.limits.EXAM_GRID_INTERVALS_MAX
    )
  )
    return;
  const radius = (v: number) => (horizontal ? half(String(v)) : 7.5);
  const stop = length - radius(axis.max) - 6;
  let next = 0;
  ctx.font = font(15);
  ctx.textAlign = horizontal ? 'center' : 'right';
  for (let i = 0; i <= intervals; i++) {
    const last = i === intervals;
    if (major !== (last || i % axis.divisions === 0)) continue;
    const at = last ? length : (length * i * step) / range;
    const tick = major ? 5 : 0;
    if (i !== 0) {
      if (horizontal) {
        ctx.moveTo(108 + at, 54);
        ctx.lineTo(108 + at, 270 + tick);
      } else {
        ctx.moveTo(108 - tick, 270 - at);
        ctx.lineTo(544, 270 - at);
      }
    }
    if (!major) continue;
    const value = last
      ? axis.max
      : (lower + (i / axis.divisions) * step) / 1000;
    const size = radius(value);
    if (i !== 0 && !last && (at - size < next || at + size > stop)) continue;
    if (horizontal) ctx.fillText(String(value), 108 + at, 291);
    else ctx.fillText(String(value), 98, 270 - at);
    next = at + size + 6;
  }
}

function axisLabels(
  ctx: DrawContext,
  paper: Paper,
  xLabel: string,
  yLabel: string
) {
  ctx.font = font(17);
  ctx.fillStyle = paper.text;
  ctx.textAlign = 'center';
  if (yLabel) ctx.fillText(yLabel, 300, 24);
  if (xLabel) ctx.fillText(xLabel, 300, 337);
}

function tickStep(peak: number) {
  let unit = 1;
  while (unit * 60 < peak) unit *= 10;
  return (
    unit *
    (peak <= 6 * unit ? 1 : peak <= 12 * unit ? 2 : peak <= 30 * unit ? 5 : 10)
  );
}

function groupedPlot(
  ctx: DrawContext,
  paper: Paper,
  {
    kind,
    edges,
    frequencies,
    straight,
    xLabel,
    yLabel,
  }: Extract<Statistics, { edges: number[] }>
) {
  // Integer thousandths keep the widths of bins like [999999.999, 1000000]
  // exact. Density ticks in units of 10^-7 cover the smallest possible peak
  // (one observation across two million) without floating-point label noise.
  const milli = edges.map((v) => Math.round(v * 1000));
  const last = frequencies.length;
  const histogram = kind === 'histogram';
  const cumulative = kind === 'cumulativeFrequency';
  const polygon = kind === 'frequencyPolygon';
  // Equal classes plot frequency, unequal ones frequency density.
  const density =
    histogram &&
    milli.some((v, i) => i > 1 && v - milli[i - 1] !== milli[1] - milli[0]);
  // A polygon closes on the axis at the mid-points of an empty class on
  // either side, each as wide as its neighbour.
  const ticks = polygon
    ? [2 * milli[0] - milli[1], ...milli, 2 * milli[last] - milli[last - 1]]
    : milli;
  const values: number[] = cumulative || polygon ? [0] : [];
  for (const [i, n] of frequencies.entries()) {
    if (density) values.push((n * 1e10) / (milli[i + 1] - milli[i]));
    else if (cumulative) values.push(values[i] + n);
    else values.push(n);
  }
  if (polygon) values.push(0);
  const peak = Math.max(...values);
  const step = tickStep(peak);
  const count = Math.ceil(peak / step);
  const end = ticks.length - 1;
  const xs = ticks.map(
    (v) => 108 + (436 * (v - ticks[0])) / (ticks[end] - ticks[0])
  );
  const base = 270;
  ctx.font = font(15);
  ctx.textAlign = 'right';
  ctx.fillStyle = paper.number;
  ctx.strokeStyle = paper.rule;
  if (!histogram) {
    // One linear grid across unequal classes. Ten subdivisions per major step, at most 60 lines.
    ctx.lineWidth = 0.6;
    const span = ticks[end] - ticks[0];
    const stride = tickStep(span);
    for (let i = 1; i * stride <= 10 * span; i++) {
      const x = 108 + (436 * i * stride) / (10 * span);
      line(ctx, x, 54, x, base);
    }
    const parts = step >= 10 ? 10 : step;
    for (let i = 1; i < count * parts; i++) {
      if (i % parts === 0) continue;
      const y = base - (216 * i) / (count * parts);
      line(ctx, 108, y, 544, y);
    }
  }
  ctx.lineWidth = 1;
  for (let i = 0; i <= count; i++) {
    const y = base - (216 * i) / count;
    line(ctx, 108, y, 544, y);
    ctx.fillText(String((i * step) / (density ? 1e7 : 1)), 98, y);
  }
  if (histogram) {
    ctx.fillStyle = paper.major;
    ctx.strokeStyle = paper.ink;
    ctx.lineWidth = 1.75;
    for (const [i, d] of values.entries()) {
      if (!d) continue;
      const h = (216 * d) / (step * count);
      const w = xs[i + 1] - xs[i];
      ctx.fillRect(xs[i], base - h, w, h);
      ctx.strokeRect(xs[i], base - h, w, h);
    }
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
  const labels = ticks.map((v) => String(v / 1000));
  const stop = xs[end] - half(labels[end]) - 6;
  for (const [i, label] of labels.entries()) {
    const x = xs[i];
    const size = half(label);
    line(ctx, x, base, x, base + 6);
    const row = i === end || (x - size >= next[0] && x + size <= stop) ? 0 : 1;
    if (x - size < next[row]) continue;
    ctx.fillText(label, x, 289 + row * 18);
    next[row] = x + size + 6;
  }
  if (!histogram)
    frequencyLine(
      ctx,
      paper,
      xs,
      values.map((n) => base - (216 * n) / (step * count)),
      cumulative,
      straight
    );
  axisLabels(ctx, paper, xLabel, yLabel);
}

function stemLeaf(
  ctx: DrawContext,
  paper: Paper,
  { rows: body, key, headings }: Extract<Statistics, { kind: 'stemLeaf' }>
) {
  const rows = headings ? [headings, ...body] : body;
  const pitch = Math.min(40, (key ? 288 : 336) / rows.length);
  const height = pitch * rows.length;
  const top = (360 - height - (key ? 48 : 0)) / 2;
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
  if (headings)
    line(
      ctx,
      split - stems * scale - 26,
      top + pitch,
      split + leaves * scale + 26,
      top + pitch
    );
  ctx.fillStyle = paper.text;
  ctx.font = font(Math.floor(size * scale));
  for (const [i, row] of rows.entries()) {
    const y = top + pitch * (i + 0.5);
    ctx.textAlign = 'right';
    ctx.fillText(literal(row.stem), split - 16, y);
    ctx.textAlign = 'left';
    ctx.fillText(literal(row.leaves), split + 16, y);
  }
  if (!key) return;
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
    case 'examGrid':
      // Keep the axes solid at crossings and batch the grid by line weight.
      ctx.fillStyle = paper.number;
      for (const major of [false, true]) {
        ctx.lineWidth = major ? 1 : 0.8;
        ctx.strokeStyle = major ? paper.axis : paper.rule;
        ctx.beginPath();
        gridAxis(ctx, data.x, true, major);
        gridAxis(ctx, data.y, false, major);
        ctx.stroke();
      }
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = paper.ink;
      line(ctx, 108, 54, 108, 275);
      line(ctx, 103, 270, 544, 270);
      axisLabels(ctx, paper, data.x.label, data.y.label);
      break;
    case 'box':
      box(ctx, paper, data);
      break;
    case 'examBars':
      examBars(ctx, paper, data);
      break;
    case 'frequencyPolygon':
    case 'cumulativeFrequency':
    case 'histogram':
      groupedPlot(ctx, paper, data);
      break;
    case 'stemLeaf':
      stemLeaf(ctx, paper, data);
      break;
  }
  ctx.restore();
  if (!data.borderless) {
    ctx.strokeStyle = paper.edge;
    ctx.lineWidth = 1;
    ctx.strokeRect(x, y, w, h);
  }
  ctx.restore();
}
