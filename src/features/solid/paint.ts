import type { Figure, FigureLine, Vec } from './figure';

/* A solid's figure painted: on a 2D canvas (the board's card, the editor, Look
 * around) or as SVG (the stamp following the pointer, the saved board's preview),
 * in the mock's line weights: edges 2, hidden edges 1.4 dashed 6 5, added segments
 * 1.6, angle arcs and right angles 1.4, placed points' dots 3.5 and ready-made
 * centres' 3; names 14 px, lengths 13 px, angle labels 17 px italic. */

export type SolidInk = {
  /** Lines, names and angle labels. */
  ink: string;
  /** Length labels. */
  quiet: string;
};

const EDGE = 2;
const HIDDEN = 1.4;
const SEGMENT = 1.6;
const ARC = 1.4;
const DASH = [6, 5];
const POINT_DOT = 3.5;
const CENTRE_DOT = 3;
/** Each label's font, for the editor's hit tests too. */
export const FONT = {
  angle: 'italic 17px "Times New Roman", serif',
  length: '13px Arial, sans-serif',
  name: '14px Arial, sans-serif',
};

function trace(ctx: CanvasRenderingContext2D, line: Vec[]) {
  ctx.moveTo(line[0][0], line[0][1]);
  for (let i = 1; i < line.length; i++) ctx.lineTo(line[i][0], line[i][1]);
}

/** The marks' lines, dashed or whole. */
const markLines = (figure: Figure, dashed: boolean) =>
  figure.marks.flatMap(({ lines = [] }) =>
    lines.flatMap((one: FigureLine) =>
      one.dashed === dashed ? [one.line] : []
    )
  );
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
  { ink, quiet }: SolidInk
) {
  ctx.save();
  ctx.strokeStyle = ink;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const stroke = (lines: Vec[][], width: number, dashed = false) => {
    if (!lines.length) return;
    ctx.lineWidth = width;
    ctx.setLineDash(dashed ? DASH : []);
    ctx.beginPath();
    for (const line of lines) trace(ctx, line);
    ctx.stroke();
  };
  stroke(figure.hidden, HIDDEN, true);
  stroke(markLines(figure, true), HIDDEN, true);
  stroke(figure.edges, EDGE);
  if (figure.circle) {
    const { at, r } = figure.circle;
    ctx.lineWidth = EDGE;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(at[0], at[1], r, 0, Math.PI * 2);
    ctx.stroke();
  }
  stroke(markLines(figure, false), SEGMENT);
  stroke(markArcs(figure), ARC);
  ctx.fillStyle = ink;
  for (const [[x, y], r] of dotsOf(figure)) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = FONT.name;
  for (const { at, text } of figure.names) ctx.fillText(text, at[0], at[1]);
  for (const { label, type } of figure.marks) {
    if (!label) continue;
    const angle =
      type === 'angle' || type === 'lineFace' || type === 'faceAngle';
    ctx.font = angle ? FONT.angle : FONT.length;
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
  pixel = 0
) {
  const width = (value: number) => num(Math.max(value, pixel));
  const path = (lines: Vec[][], weight: number, dashed = false) =>
    lines.length
      ? `<path d="${pathOf(lines)}" fill="none" stroke="${ink}" stroke-width="${width(weight)}"${dashed ? ` stroke-dasharray="${DASH.join(' ')}"` : ''} stroke-linecap="round" stroke-linejoin="round"/>`
      : '';
  const text = (
    [x, y]: Vec,
    value: string,
    size: number,
    fill: string,
    serif = false
  ) =>
    `<text x="${num(x)}" y="${num(y)}" font-size="${size}" font-family="${serif ? 'Times New Roman, serif' : 'Arial, sans-serif'}"${serif ? ' font-style="italic"' : ''} text-anchor="middle" dominant-baseline="central" fill="${fill}" stroke="none">${escapeText(value)}</text>`;
  const parts = [
    path(figure.hidden, HIDDEN, true),
    path(markLines(figure, true), HIDDEN, true),
    path(figure.edges, EDGE),
    figure.circle
      ? `<circle cx="${num(figure.circle.at[0])}" cy="${num(figure.circle.at[1])}" r="${num(figure.circle.r)}" fill="none" stroke="${ink}" stroke-width="${width(EDGE)}"/>`
      : '',
    path(markLines(figure, false), SEGMENT),
    path(markArcs(figure), ARC),
    ...dotsOf(figure).map(
      ([[x, y], r]) =>
        `<circle cx="${num(x)}" cy="${num(y)}" r="${num(Math.max(r, pixel))}" fill="${ink}" stroke="none"/>`
    ),
    ...figure.names.map(({ at: place, text: name }) =>
      text(place, name, 14, ink)
    ),
    ...figure.marks.flatMap(({ label, type }) =>
      label
        ? [
            type === 'length'
              ? text(label.at, label.text, 13, quiet)
              : text(label.at, label.text, 17, ink, true),
          ]
        : []
    ),
  ].join('');
  return at[0] || at[1]
    ? `<g transform="translate(${num(at[0])} ${num(at[1])})">${parts}</g>`
    : parts;
}
