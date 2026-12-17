import { type Figure, type FigureLine, labelLeader, type Vec } from './figure';

/* A solid's figure painted: on a 2D canvas (the board's card, the editor, Look
 * around) or as SVG (the stamp following the pointer, the saved board's preview),
 * in the mock's line weights: edges 2, hidden edges 1.4 dashed 6 5, added segments
 * 1.6, angle arcs and right angles 1.4, placed points' dots 3.5 and ready-made
 * centres' 3; names 14 px, lengths 13 px, angle labels 17 px italic. */

export type SolidInk = {
  /** Lines, names and angle labels. */
  ink: string;
  /** Lengths, measurements and text. */
  quiet: string;
};

/** Lay out large cards in a smaller frame so label sizes, gaps and
 * collision checks scale together. Keep the pen in board units. */
export const solidCardScale = (w: number, h: number) =>
  Math.min(2.5, Math.max(1, Math.min(w, h) / 360));

const penDash = (dash: number[], scale: number) =>
  scale === 1 || !dash.length ? dash : dash.map((n) => n / scale);

const isAngle = (type: Figure['marks'][number]['type']) =>
  type === 'angle' ||
  type === 'planeAngle' ||
  type === 'lineFace' ||
  type === 'faceAngle';

const SHADE = 0.22;
const EDGE = 2;
const HIDDEN = 1.4;
const SEGMENT = 1.6;
const ARC = 1.4;
const DASH = [6, 5];
const PATTERNS = { dashed: DASH, dotted: [1, 5], solid: [] };
export const dashOf = (style: FigureLine['style']) => PATTERNS[style];
export const widthOf = ({
  style,
  weight,
}: Pick<FigureLine, 'style' | 'weight'>) =>
  ((style === 'dashed' ? HIDDEN : SEGMENT) * weight) / 2;
const POINT_DOT = 3.5;
const CENTRE_DOT = 3;
/** Each label's font, for the editor's hit tests too. */
export const labelSize = (
  type: Figure['marks'][number]['type'],
  size?: number
) => size ?? (isAngle(type) ? 17 : 13);
export const labelFont = (
  type: Figure['marks'][number]['type'],
  size?: number
) =>
  isAngle(type)
    ? `italic ${size ?? 17}px "Times New Roman", serif`
    : `${size ?? 13}px Arial, sans-serif`;
export const nameFont = (size = 14) => `${size}px Arial, sans-serif`;
function trace(ctx: CanvasRenderingContext2D, line: Vec[]) {
  ctx.moveTo(line[0][0], line[0][1]);
  for (let i = 1; i < line.length; i++) ctx.lineTo(line[i][0], line[i][1]);
}

/** Batch equal strokes in both the canvas and its SVG preview. */
function markStrokes(figure: Figure) {
  const strokes = new Map<
    string,
    { lines: Vec[][]; width: number; dash: number[] }
  >();
  const add = (line: FigureLine<Vec[]>) => {
    const key = line.style + line.weight;
    const found = strokes.get(key);
    if (found) found.lines.push(line.line);
    else
      strokes.set(key, {
        dash: dashOf(line.style),
        lines: [line.line],
        width: widthOf(line),
      });
  };
  for (const { lines } of figure.marks) lines?.forEach(add);
  for (const { anchor, at, size, leader, text } of figure.names) {
    if (!leader || !anchor) continue;
    const line = labelLeader(anchor, at, text, size ?? 14);
    if (line) add(line);
  }
  return [...strokes.values()];
}
const chevrons = (figure: Figure) =>
  figure.marks.flatMap((mark) => mark.chevrons ?? []);
/** The marks' arcs and right angles. */
const markArcs = (figure: Figure) =>
  figure.marks.flatMap(({ arc, squares = [] }) => [
    ...(arc ? [arc] : []),
    ...squares,
  ]);
/** Every dot and its size. */
const dotsOf = (figure: Figure): [Vec, number][] => [
  ...figure.dots.map((at): [Vec, number] => [at, CENTRE_DOT]),
  ...figure.marks.flatMap(({ dot }): [Vec, number][] =>
    dot ? [[dot, POINT_DOT]] : []
  ),
];

export function paintFigure(
  ctx: CanvasRenderingContext2D,
  figure: Figure,
  { ink, quiet }: SolidInk,
  scale = 1
) {
  ctx.save();
  if (scale !== 1) ctx.scale(scale, scale);
  ctx.save();
  ctx.globalAlpha *= SHADE;
  ctx.fillStyle = ink;
  for (const { shade } of figure.marks)
    if (shade) {
      ctx.beginPath();
      trace(ctx, shade);
      ctx.closePath();
      ctx.fill();
    }
  ctx.restore();
  ctx.strokeStyle = ink;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const stroke = (lines: Vec[][], width: number, dash: number[] = []) => {
    if (!lines.length) return;
    ctx.lineWidth = width / scale;
    ctx.setLineDash(penDash(dash, scale));
    ctx.beginPath();
    for (const line of lines) trace(ctx, line);
    ctx.stroke();
  };
  const strokes = markStrokes(figure);
  stroke(figure.discarded, SEGMENT, PATTERNS.dotted);
  stroke(figure.hidden, HIDDEN, DASH);
  for (const { lines, width, dash } of strokes)
    if (dash.length) stroke(lines, width, dash);
  stroke(figure.edges, EDGE);
  if (figure.circle) {
    const { at, r } = figure.circle;
    ctx.lineWidth = EDGE / scale;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(at[0], at[1], r, 0, Math.PI * 2);
    ctx.stroke();
  }
  for (const { lines, width, dash } of strokes)
    if (!dash.length) stroke(lines, width);
  stroke(chevrons(figure), 1.5);
  stroke(markArcs(figure), ARC);
  ctx.fillStyle = ink;
  for (const [[x, y], r] of dotsOf(figure)) {
    ctx.beginPath();
    ctx.arc(x, y, r / scale, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const { at, text, size } of figure.names) {
    ctx.font = nameFont(size);
    ctx.fillText(text, at[0], at[1]);
  }
  for (const { label, type } of figure.marks) {
    if (!label) continue;
    const angle = isAngle(type);
    ctx.font = labelFont(type, label.size);
    ctx.fillStyle = angle ? ink : quiet;
    ctx.fillText(label.text, label.at[0], label.at[1]);
  }
  ctx.restore();
}

const num = (value: number) => Math.round(value * 100) / 100;
const pathOf = (lines: Vec[][]) =>
  lines
    .map((line) =>
      line.map(([x, y], i) => `${i ? 'L' : 'M'}${num(x)} ${num(y)}`).join('')
    )
    .join('');
const escapeText = (text: string) =>
  text.replace(
    /[&<>"]/g,
    (char) =>
      ({ '"': '&quot;', '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char] ?? char
  );

/** The figure as SVG elements (no `<svg>` round them), shifted by `at`. Lines are
 * never thinner than `pixel`, one pixel of the picture they go in. */
export function figureSvg(
  figure: Figure,
  { ink, quiet }: SolidInk,
  at: Vec = [0, 0],
  pixel = 0,
  scale = 1
) {
  const width = (value: number) => Math.max(num(value), pixel) / scale;
  const path = (lines: Vec[][], weight: number, dash: number[] = []) =>
    lines.length
      ? `<path d="${pathOf(lines)}" fill="none" stroke="${ink}" stroke-width="${width(weight)}"${dash.length ? ` stroke-dasharray="${penDash(dash, scale).join(' ')}"` : ''} stroke-linecap="round" stroke-linejoin="round"/>`
      : '';
  const text = (
    [x, y]: Vec,
    value: string,
    size: number,
    fill: string,
    serif = false
  ) =>
    `<text x="${num(x)}" y="${num(y)}" font-size="${size}" font-family="${serif ? 'Times New Roman, serif' : 'Arial, sans-serif'}"${serif ? ' font-style="italic"' : ''} text-anchor="middle" dominant-baseline="central" fill="${fill}" stroke="none">${escapeText(value)}</text>`;
  const strokes = markStrokes(figure);
  const parts = [
    ...figure.marks.flatMap(({ shade }) =>
      shade
        ? [
            `<path d="${pathOf([shade])}Z" fill="${ink}" fill-opacity="${SHADE}" stroke="none"/>`,
          ]
        : []
    ),
    path(figure.discarded, SEGMENT, PATTERNS.dotted),
    path(figure.hidden, HIDDEN, DASH),
    ...strokes.map(({ lines, width, dash }) =>
      dash.length ? path(lines, width, dash) : ''
    ),
    path(figure.edges, EDGE),
    figure.circle
      ? `<circle cx="${num(figure.circle.at[0])}" cy="${num(figure.circle.at[1])}" r="${num(figure.circle.r)}" fill="none" stroke="${ink}" stroke-width="${width(EDGE)}"/>`
      : '',
    ...strokes.map(({ lines, width, dash }) =>
      dash.length ? '' : path(lines, width)
    ),
    path(chevrons(figure), 1.5),
    path(markArcs(figure), ARC),
    ...dotsOf(figure).map(
      ([[x, y], r]) =>
        `<circle cx="${num(x)}" cy="${num(y)}" r="${width(r)}" fill="${ink}" stroke="none"/>`
    ),
    ...figure.names.map(({ at: place, text: name, size }) =>
      text(place, name, size ?? 14, ink)
    ),
    ...figure.marks.flatMap(({ label, type }) =>
      label
        ? [
            isAngle(type)
              ? text(label.at, label.text, label.size ?? 17, ink, true)
              : text(label.at, label.text, label.size ?? 13, quiet),
          ]
        : []
    ),
  ].join('');
  if (!at[0] && !at[1] && scale === 1) return parts;
  const shift = `translate(${num(at[0])} ${num(at[1])})`;
  const transform = scale === 1 ? shift : `${shift} scale(${scale})`;
  return `<g transform="${transform}">${parts}</g>`;
}
