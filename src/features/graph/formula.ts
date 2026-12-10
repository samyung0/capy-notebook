/** A formula laid out by KaTeX, kept as drawing steps any canvas replays: the board's
 * formula cards and formulas on a graph. KaTeX loads on first use. */
import { QUESTION_GRAPH_LATEX_MAX } from '@/api/limits.generated';
import { formulaOptions } from './katexOptions';
import { FORMULA_SIZE } from './model';

const FONT_SIZE = 24;
const VIEWBOX_GAPS = /[\s,]+/;
/** A background no one set, as getComputedStyle writes it. */
const TRANSPARENT = 'rgba(0, 0, 0, 0)';

/** KaTeX and its stylesheet, loaded once a board holds a formula or the formula editor
 * opens: most boards have none (84 KB gzipped). */
let katexLoad: Promise<typeof import('katex').default> | null = null;
export const loadKatex = () => {
  katexLoad ??= Promise.all([
    import('katex'),
    import('katex/dist/katex.min.css'),
  ]).then(
    ([module]) => module.default,
    (error) => {
      katexLoad = null;
      throw error;
    }
  );
  return katexLoad;
};

/** One step of drawing a formula, at its laid-out size from its top left. */
type Step =
  | {
      color: string;
      font: string;
      kind: 'text';
      text: string;
      x: number;
      y: number;
    }
  | { color: string; h: number; kind: 'rule'; w: number; x: number; y: number }
  | {
      color: string;
      kind: 'line';
      width: number;
      x1: number;
      x2: number;
      y1: number;
      y2: number;
    }
  | {
      clip: { h: number; w: number; x: number; y: number } | null;
      h: number;
      image: HTMLImageElement;
      kind: 'shape';
      w: number;
      x: number;
      y: number;
    };
/** A formula as glyphs, rules, strokes and stretched shapes, replayed at whatever size its card
 * has, so it stays sharp when the card grows or the board zooms in. */
export type Drawn = { h: number; steps: Step[]; w: number };

/** A stretched sign's own vector (a root, a tall bracket) for the SVG export,
 * which takes no picture: KaTeX's paths in their viewBox, fitted to the drawn
 * box as `aspect` (its preserveAspectRatio) says. Keyed by the shape's image. */
export type Shape = {
  aspect: string;
  color: string;
  paths: string[];
  viewBox: [number, number, number, number];
};
export const shapes = new WeakMap<object, Shape>();

const drawings = new Map<string, Promise<Drawn>>();
const ready = new Map<string, Drawn>();
/** Formulas KaTeX refused: refused again at once, never laid out again. */
const refused = new Set<string>();

type Box = { h: number; w: number; x: number; y: number };
type Side = 'Bottom' | 'Left' | 'Right' | 'Top';
/** The computed styles an element's own box draws from. */
export type BoxStyle = Pick<
  CSSStyleDeclaration,
  'backgroundColor' | `border${Side}${'Color' | 'Style' | 'Width'}`
>;

/** Where a dashed border's dashes fall along its `length`: dashes three times
 * its thickness, the gaps about as long, stretched so the side begins and ends
 * with a dash. A side too short for two dashes is one. */
export function dashes(length: number, thickness: number): [number, number][] {
  const dash = thickness * 3;
  const count = Math.round((length + dash) / (2 * dash));
  if (count < 2) return [[0, length]];
  const gap = (length - count * dash) / (count - 1);
  return Array.from({ length: count }, (_, i) => [i * (dash + gap), dash]);
}

/** What an element's own box draws under its children, as the browser paints
 * KaTeX's HTML: its background (\colorbox, \fcolorbox), then its borders:
 * fraction and \overline bars, \hline, \boxed and \fbox outlines, array
 * rules, \angl; dashed ones (\hdashline, an array's `:`) as dashes. `at` is
 * the element's border box. */
export function boxSteps(style: BoxStyle, at: Box): Step[] {
  const steps: Step[] = [];
  if (style.backgroundColor !== TRANSPARENT)
    steps.push({ color: style.backgroundColor, kind: 'rule', ...at });
  const width = (side: Side) =>
    ['none', 'hidden'].includes(style[`border${side}Style`])
      ? 0
      : Number.parseFloat(style[`border${side}Width`]) || 0;
  const [top, right, bottom, left] = (
    ['Top', 'Right', 'Bottom', 'Left'] as const
  ).map(width);
  // Top and bottom run the box's width, the sides between them.
  const edges = [
    { across: true, h: top, side: 'Top', w: at.w, x: at.x, y: at.y },
    {
      across: true,
      h: bottom,
      side: 'Bottom',
      w: at.w,
      x: at.x,
      y: at.y + at.h - bottom,
    },
    {
      across: false,
      h: at.h - top - bottom,
      side: 'Left',
      w: left,
      x: at.x,
      y: at.y + top,
    },
    {
      across: false,
      h: at.h - top - bottom,
      side: 'Right',
      w: right,
      x: at.x + at.w - right,
      y: at.y + top,
    },
  ] as const;
  for (const { across, side, ...edge } of edges) {
    if (edge.w <= 0 || edge.h <= 0) continue;
    const color = style[`border${side}Color`];
    if (style[`border${side}Style`] !== 'dashed') {
      steps.push({ color, kind: 'rule', ...edge });
      continue;
    }
    for (const [start, length] of dashes(
      across ? edge.w : edge.h,
      across ? edge.h : edge.w
    ))
      steps.push(
        across
          ? { ...edge, color, kind: 'rule', w: length, x: edge.x + start }
          : { ...edge, color, h: length, kind: 'rule', y: edge.y + start }
      );
  }
  return steps;
}

/** One stroke of \cancel, \bcancel or \xcancel: KaTeX's SVG line, its ends
 * in pixels or percent of the SVG's box `at`. */
export function lineStep(
  ends: Record<'x1' | 'x2' | 'y1' | 'y2', string>,
  width: number,
  color: string,
  at: Box
): Step {
  const along = (value: string, start: number, size: number) =>
    start +
    (value.endsWith('%')
      ? (Number.parseFloat(value) / 100) * size
      : Number.parseFloat(value));
  return {
    color,
    kind: 'line',
    width,
    x1: along(ends.x1, at.x, at.w),
    x2: along(ends.x2, at.x, at.w),
    y1: along(ends.y1, at.y, at.h),
    y2: along(ends.y2, at.y, at.h),
  };
}

/** KaTeX lays a formula out in HTML, which BlockSuite's export (html2canvas) can't
 * read, so where its glyphs, rules and stretched SVGs sit is kept as steps the board
 * and the marking image draw. */
async function layOut(latex: string): Promise<Drawn> {
  const host = document.createElement('div');
  // The padding keeps tall glyphs and stretched delimiters inside the card.
  host.style.cssText = `position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;padding:${FONT_SIZE / 3}px 2px;font-size:${FONT_SIZE}px;font-weight:400;color:#000;white-space:nowrap;width:max-content`;
  const katex = await loadKatex();
  document.body.append(host);
  try {
    katex.render(latex, host, formulaOptions());
    await document.fonts.ready;
    const box = host.getBoundingClientRect();
    const measure = document.createElement('canvas').getContext('2d');
    if (!measure) throw new Error('no canvas context');
    const steps: Step[] = [];
    const stretched: SVGElement[] = [];
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        if (!node.textContent?.trim() || !node.parentElement) return;
        const range = document.createRange();
        range.selectNodeContents(node);
        const at = range.getBoundingClientRect();
        const style = getComputedStyle(node.parentElement);
        const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        measure.font = font;
        const metrics = measure.measureText(node.textContent);
        const ascent = metrics.fontBoundingBoxAscent;
        const height = ascent + metrics.fontBoundingBoxDescent;
        steps.push({
          color: style.color,
          font,
          kind: 'text',
          text: node.textContent,
          x: at.left - box.x,
          y: at.top - box.y + (at.height - height) / 2 + ascent,
        });
        return;
      }
      if (!(node instanceof Element)) return;
      const at = node.getBoundingClientRect();
      const local = {
        h: at.height,
        w: at.width,
        x: at.left - box.x,
        y: at.top - box.y,
      };
      if (node instanceof SVGElement) {
        // KaTeX draws a \cancel's strokes as SVG lines, corner to corner.
        const lines = node.querySelectorAll('line');
        if (!lines.length) stretched.push(node);
        for (const line of lines) {
          const { color, strokeWidth } = getComputedStyle(line);
          steps.push(
            lineStep(
              {
                // SVG's own defaults for a missing end.
                x1: line.getAttribute('x1') ?? '0',
                x2: line.getAttribute('x2') ?? '0',
                y1: line.getAttribute('y1') ?? '0',
                y2: line.getAttribute('y2') ?? '0',
              },
              Number.parseFloat(strokeWidth),
              color,
              local
            )
          );
        }
        return;
      }
      steps.push(...boxSteps(getComputedStyle(node), local));
      for (const child of node.childNodes) walk(child);
    };
    walk(host);
    for (const shape of stretched) {
      const at = shape.getBoundingClientRect();
      // The picture sees none of KaTeX's styles: its colour is set on it.
      const { color } = getComputedStyle(shape);
      const copy = shape.cloneNode(true) as SVGElement;
      copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      copy.setAttribute('width', `${at.width}`);
      copy.setAttribute('height', `${at.height}`);
      copy.setAttribute('fill', color);
      const image = new Image();
      image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
      await image.decode();
      const viewBox = shape
        .getAttribute('viewBox')
        ?.trim()
        .split(VIEWBOX_GAPS)
        .map(Number);
      if (viewBox?.length === 4 && viewBox.every(Number.isFinite))
        shapes.set(image, {
          // SVG's own default when KaTeX sets none.
          aspect: shape.getAttribute('preserveAspectRatio') ?? 'xMidYMid meet',
          color,
          paths: [...shape.querySelectorAll('path')].flatMap((path) => {
            const d = path.getAttribute('d');
            return d ? [d] : [];
          }),
          viewBox: viewBox as Shape['viewBox'],
        });
      // KaTeX stretches a root's bar with a 400em SVG cut off by a parent.
      const cut = (function clipOf(el: Element | null): Element | null {
        if (!el || el === host) return null;
        return getComputedStyle(el).overflow === 'hidden'
          ? el
          : clipOf(el.parentElement);
      })(shape.parentElement)?.getBoundingClientRect();
      steps.push({
        clip: cut
          ? {
              h: cut.height,
              w: cut.width,
              x: cut.left - box.x,
              y: cut.top - box.y,
            }
          : null,
        h: at.height,
        image,
        kind: 'shape',
        w: at.width,
        x: at.left - box.x,
        y: at.top - box.y,
      });
    }
    return { h: box.height, steps, w: box.width };
  } finally {
    host.remove();
  }
}

/** What replaying a formula draws with: a canvas, or the SVG recorder, which
 * writes the stretched shapes from `shapes` (an SVG takes no picture). */
export type ReplayContext = Pick<
  CanvasRenderingContext2D,
  | 'beginPath'
  | 'clip'
  | 'drawImage'
  | 'fillRect'
  | 'fillText'
  | 'lineTo'
  | 'moveTo'
  | 'rect'
  | 'restore'
  | 'save'
  | 'setLineDash'
  | 'stroke'
> &
  Pick<
    CanvasRenderingContext2D,
    | 'fillStyle'
    | 'font'
    | 'lineCap'
    | 'lineWidth'
    | 'strokeStyle'
    | 'textAlign'
    | 'textBaseline'
  >;

/** Draws a laid-out formula from the context's origin at its laid-out size. */
export function replay(ctx: ReplayContext, { steps }: Drawn) {
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  for (const step of steps) {
    if (step.kind === 'text') {
      ctx.font = step.font;
      ctx.fillStyle = step.color;
      ctx.fillText(step.text, step.x, step.y);
    } else if (step.kind === 'rule') {
      ctx.fillStyle = step.color;
      ctx.fillRect(step.x, step.y, step.w, step.h);
    } else if (step.kind === 'line') {
      ctx.strokeStyle = step.color;
      ctx.lineWidth = step.width;
      ctx.lineCap = 'butt';
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(step.x1, step.y1);
      ctx.lineTo(step.x2, step.y2);
      ctx.stroke();
    } else {
      ctx.save();
      if (step.clip) {
        ctx.beginPath();
        ctx.rect(step.clip.x, step.clip.y, step.clip.w, step.clip.h);
        ctx.clip();
      }
      ctx.drawImage(step.image, step.x, step.y, step.w, step.h);
      ctx.restore();
    }
  }
}

/** A formula laid out already, or nothing yet (`drawing` lays it out). */
export const laidOut = (latex: string) => ready.get(latex);

/** Forgets every laid-out formula, when the board closes. */
export function forgetFormulas() {
  ready.clear();
  drawings.clear();
  refused.clear();
}

export function drawing(latex: string) {
  let pending = drawings.get(latex);
  if (!pending) {
    pending = layOut(latex).then(
      (drawn) => {
        ready.set(latex, drawn);
        return drawn;
      },
      (error: unknown) => {
        // KaTeX refuses a formula every time; anything else is tried again.
        if (error instanceof Error && error.name === 'ParseError')
          refused.add(latex);
        else drawings.delete(latex);
        throw error;
      }
    );
    drawings.set(latex, pending);
  }
  return pending;
}

/** Whether KaTeX refused `latex` (`drawing` rejected it with its ParseError). */
export const formulaRefused = (latex: string) => refused.has(latex);

/** Whether `latex` draws once laid out and isn't yet: what shows it draws
 * again then (`formulaAt`'s `refresh`). */
export const formulaPending = (latex: string) =>
  latex.length <= QUESTION_GRAPH_LATEX_MAX &&
  !laidOut(latex) &&
  !refused.has(latex);

/** A formula laid out, or nothing yet: it's laid out and `refresh` draws again. One
 * KaTeX can't read stays undrawn, and so does one past the longest a graph or a
 * formula card holds. */
export function formulaAt(latex: string, refresh: () => void) {
  if (latex.length > QUESTION_GRAPH_LATEX_MAX) return;
  const drawn = laidOut(latex);
  if (!drawn) drawing(latex).then(refresh, () => undefined);
  return drawn;
}

/** Where a formula's laid-out box sits on screen at its size, centred on its point:
 * laid out at FONT_SIZE, drawn at its size. */
export function formulaBox(
  drawn: Drawn,
  x: number,
  y: number,
  size = FORMULA_SIZE
) {
  const scale = size / FONT_SIZE;
  const w = drawn.w * scale;
  const h = drawn.h * scale;
  return { h, scale, w, x: x - w / 2, y: y - h / 2 };
}
