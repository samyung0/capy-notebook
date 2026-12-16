import { drawGraph, drawMarks } from '@/features/graph/draw';
import { formulaAt, replay } from '@/features/graph/formula';
import {
  type ElementEntry,
  type Keyed,
  readElements,
} from '@/features/graph/keyed';
import type { GraphElement } from '@/features/graph/model';
import { EXPORT_PAPER } from '@/features/graph/paper';
import {
  type PlaneView,
  planeBoard,
  viewOfPlane,
} from '@/features/graph/planeEditing';
import { POLYGON_CORNERS } from '@/features/graph/shapeKinds';
import { canvasMeasure, SvgRecorder } from '@/features/graph/svg';
import { cardFigure, type HiddenEdges } from '@/features/solid/figure';
import type { SolidForm, SolidMark } from '@/features/solid/form';
import { figureSvg, solidCardScale } from '@/features/solid/paint';
import { m } from '@/i18n';
import { fromBase64 } from './base64';
import {
  BAR_SHARE,
  barPlot,
  CARD_PADS,
  type ChartBar,
  drawPieAngles,
  filledSlices,
  INK,
  onScreen,
  type PieSpoke,
  pieCircle,
} from './boardData';
import { AREA_PROP, areaBox, type Box, unite, type Vec } from './boardGeometry';
import { BoardLoadError, checkSavedBoard } from './boardLoad';
import { type BoardKind, type Fields, isPlace } from './boardRules';
import { isPolygonCorners } from './polygonShape';
import { cardOf } from './serverDrawn';
import {
  isMarkedShape,
  isMarksFrame,
  marksBox,
  marksToGraph,
  markTypeOf,
  type Outline,
  outlineOf,
  type ShapeMark,
  takesMarks,
} from './shapeMarks';
import type { Statistics } from './statisticsData';
import { drawStatistics } from './statisticsPaint';
import { decodeStrokePoints, type StrokePoint } from './strokePoints';

/** A saved board drawn from its data as an SVG string, without the editor: what's on
 * it, not every detail (Epo 2026-11-06). It draws workspace canvas cards and the MCP
 * viewer; a question's canvas, a drawn sample and an answer drawing show their stored
 * pictures instead (Epo 2026-12-10). Framed as
 * the marking image is, on white: a question board's answer area exactly, what
 * crosses its edge cut there (Epo 2026-11-23); a workspace canvas everything.
 * Strokes are plain lines, connectors straight, formulas their LaTeX, notes a line per
 * paragraph, a placed quiz or set its title and kind, pasted images a grey box, plane
 * cards as the graph engine draws them (numbers included) without their labels and
 * formulas, no labels on charts, and solids as their cards draw them; `detail` adds
 * what the MCP viewer shows (link cards, emoji and mind maps' lines too). Throws a
 * BoardLoadError for a board that doesn't check out. */
export function drawBoardPreview(
  saved: string,
  size: { height: number; width: number },
  board: BoardKind,
  /** Cropped to the drawing, at most `size`, instead of centred in it: an
   * inline preview then starts at its column's edge. */
  fit = false,
  detail?: PreviewDetail
) {
  let update: Uint8Array;
  try {
    update = fromBase64(saved);
  } catch (cause) {
    throw new BoardLoadError('unreadable', { cause });
  }
  const { blocks, elements } = checkSavedBoard(update, board);
  /** Whether the preview draws a kind: its catalog row's card (serverDrawn.ts
   * `cardOf`), or the MCP viewer draws it (`detail`): a link or picture card. */
  const drawn = (kind: unknown) =>
    cardOf(String(kind)) !== 'nothing' ||
    (detail !== undefined && VIEWER_CARDS.has(String(kind)));
  // Where each card, shape, note and image sits, for the connectors' ends. A
  // connector sits where its ends are (below); a group and a mind map draw
  // nothing of their own (a mind map's nodes are its shapes).
  const canvas = onCanvas(blocks);
  const placed = [
    ...Object.entries(elements).filter(
      ([, element]) => element.type !== 'connector' && drawn(element.type)
    ),
    // A block on the canvas, at a place: not a note's paragraph or picture, nor
    // a note kept for page mode only.
    ...Object.entries(blocks).filter(
      ([id, block]) =>
        drawn(block['sys:flavour']) &&
        canvas.has(id) &&
        isPlace(block['prop:xywh']) &&
        block['prop:displayMode'] !== 'doc'
    ),
  ];
  const boxById = new Map(
    placed.map(([id, fields]) => [
      id,
      boxOf(fields.xywh ?? fields['prop:xywh']),
    ])
  );
  const items: Item[] = placed.map(([id, fields]) => {
    const box = boxById.get(id) as Box;
    const kind = String(fields.type ?? fields['sys:flavour']);
    return {
      box,
      fields,
      index: String(fields.index ?? fields['prop:index'] ?? ''),
      kind,
      marks:
        kind === 'shape'
          ? shapeMarksOf(box, fields, detail !== undefined)
          : null,
    };
  });
  // A connector sits where its ends are: BlockSuite never stores its place.
  for (const fields of Object.values(elements)) {
    if (fields.type !== 'connector') continue;
    const from = endPoint(fields.source, boxById);
    const to = endPoint(fields.target, boxById);
    if (!from || !to) continue;
    const box = unite([
      { h: 0, w: 0, x: from[0], y: from[1] },
      { h: 0, w: 0, x: to[0], y: to[1] },
    ]);
    items.push({
      box,
      ends: [from, to],
      fields,
      index: String(fields.index ?? ''),
      kind: 'connector',
    });
  }
  // A mind map's lines join each node to its parent: BlockSuite draws them from the
  // tree and never stores them. The viewer draws them as curves of one colour.
  if (detail)
    for (const fields of Object.values(elements)) {
      if (fields.type !== 'mindmap') continue;
      const nodes = fields.children as Record<string, { parent?: string }>;
      for (const [id, { parent }] of Object.entries(nodes)) {
        const child = boxById.get(id);
        const from = parent ? boxById.get(parent) : undefined;
        if (!(child && from)) continue;
        items.push({
          box: unite([from, child]),
          ends: branchEnds(from, child),
          fields,
          index: String(fields.index ?? ''),
          kind: 'mindmap',
        });
      }
    }
  // As the board stacks them; at the same place in the stack, a note goes over.
  items.sort((a, b) =>
    a.index === b.index
      ? Number(a.kind === 'affine:note') - Number(b.kind === 'affine:note')
      : a.index < b.index
        ? -1
        : 1
  );

  const head = (width: number, height: number) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="#fff"/>`;
  const page = Object.values(blocks).find(
    (block) => block['sys:flavour'] === 'affine:page'
  );
  const area = board === 'question' ? areaBox(page?.[AREA_PROP]) : null;
  const shown = area
    ? items.filter((item) => overlaps(figureOf(item), area))
    : items;
  if (!shown.length) return `${head(size.width, size.height)}</svg>`;

  const all = unite(shown.map(figureOf));
  const frame = area ?? {
    h: all.h + 16,
    w: all.w + 16,
    x: all.x - 8,
    y: all.y - 8,
  };
  const scale = Math.min(size.width / frame.w, size.height / frame.h);
  const width = fit ? Math.round(frame.w * scale) : size.width;
  const height = fit ? Math.round(frame.h * scale) : size.height;
  const tx = (width - frame.w * scale) / 2 - frame.x * scale;
  const ty = (height - frame.h * scale) / 2 - frame.y * scale;
  const pen: Pen = { pixel: 1 / scale };
  let body = '';
  for (const [i, item] of shown.entries()) {
    const drawn = drawItem(item, pen, blocks, i, detail);
    if (!drawn) continue;
    const rotate = turnOf(item);
    const { h, w, x, y } = item.box;
    body += rotate
      ? `<g transform="rotate(${num(rotate)} ${num(x + w / 2)} ${num(y + h / 2)})">${drawn}</g>`
      : drawn;
  }
  // The area's edge cuts what crosses it, in the margin a centred picture leaves.
  if (area)
    body = `<clipPath id="area"><rect x="${num(area.x)}" y="${num(area.y)}" width="${num(area.w)}" height="${num(area.h)}"/></clipPath><g clip-path="url(#area)">${body}</g>`;
  return `${head(width, height)}<g transform="matrix(${num(scale)} 0 0 ${num(scale)} ${num(tx)} ${num(ty)})" fill="none" stroke-linecap="round" stroke-linejoin="round" font-family="Inter, Arial, sans-serif">${body}</g></svg>`;
}

/** What the MCP viewer draws over a list preview (D9, Epo 2026-12-05): a plane's labels
 * and formulas, and formula cards as math. A formula draws once KaTeX has laid it out
 * (in the page's DOM, with KaTeX's fonts loaded); until then a card shows its LaTeX and
 * a plane leaves it out, and `refresh` is called when it's ready, to draw again. */
export type PreviewDetail = { refresh: () => void };

type Item = {
  box: Box;
  ends?: [Vec, Vec];
  fields: Fields;
  index: string;
  kind: string;
  /** A shape's marks, drawn over it. */
  marks?: ShapeMarks | null;
};
/** An item's turn in degrees about its box's middle: a block keeps it as
 * `prop:rotate` (a note, local change 56; an image). */
const turnOf = (item: Item) =>
  Number(item.fields.rotate ?? item.fields['prop:rotate']) || 0;
/** Room round a marked shape's figure for the names beside its points, which a
 * frame cropped to the drawing (the MCP viewer's) would cut. */
const NAME_ROOM = 24;
/** Where an item draws, as turned: a shape with its marks' reach (its
 * figure) and room for their names, turned about its box's middle. */
function figureOf(item: Item): Box {
  const marked = item.marks?.figure;
  const figure = marked
    ? {
        h: marked.h + NAME_ROOM * 2,
        w: marked.w + NAME_ROOM * 2,
        x: marked.x - NAME_ROOM,
        y: marked.y - NAME_ROOM,
      }
    : item.box;
  const turn = (turnOf(item) * Math.PI) / 180;
  if (!turn) return figure;
  const [cx, cy] = [item.box.x + item.box.w / 2, item.box.y + item.box.h / 2];
  const [cos, sin] = [Math.cos(turn), Math.sin(turn)];
  const corners = [
    [figure.x, figure.y],
    [figure.x + figure.w, figure.y],
    [figure.x, figure.y + figure.h],
    [figure.x + figure.w, figure.y + figure.h],
  ].map(
    ([x, y]): Vec => [
      cx + (x - cx) * cos - (y - cy) * sin,
      cy + (x - cx) * sin + (y - cy) * cos,
    ]
  );
  return unite(corners.map(([x, y]) => ({ h: 0, w: 0, x, y })));
}
/** A placed quiz or flashcard set, named as the board catalog names it: this module
 * draws without the board's own code, which the app imports it without. */
const MATERIAL_CARD = 'affine:embed-capy-material';
/** A web link (boardCards) and an emoji or GIF (boardPicture), named the same way:
 * the MCP viewer draws them, the list card nothing (their rows' `card`). */
const LINK_CARD = 'affine:embed-capy-link';
const PICTURE_CARD = 'affine:embed-capy-picture';
const VIEWER_CARDS = new Set([LINK_CARD, PICTURE_CARD]);
/** A mind map's lines: BlockSuite colours them by style and branch; one grey here. */
const BRANCH = '#929292';

/** One preview pixel in board units: lines never thinner, points never closer. */
type Pen = { pixel: number };

/** AFFiNE's own highlighter default, see-through. */
const HIGHLIGHTER = '#84cfff4d';
const FONT_SIZE_NOTE = 15;
const LINE_HEIGHT = 1.3;

function drawItem(
  { box, ends, fields, kind, marks }: Item,
  pen: Pen,
  blocks: Record<string, Fields>,
  /** The item's place in the preview, so its own ids stay its own. */
  n: number,
  detail: PreviewDetail | undefined
) {
  switch (kind) {
    case 'brush':
      return drawBrush(box, fields, pen, INK);
    case 'highlighter':
      return drawBrush(box, fields, pen, HIGHLIGHTER);
    case 'shape':
      return (
        drawShape(box, fields, pen) +
        (marks ? drawShapeMarks(marks, box, fields, pen, n) : '')
      );
    case 'text':
      return lines(
        box,
        String(fields.text ?? ''),
        Number(fields.fontSize) || 16,
        colour(fields.color, INK),
        String(fields.textAlign ?? 'center')
      );
    case 'connector':
      return ends ? drawConnector(ends, fields, pen) : '';
    case 'mindmap':
      return ends ? drawBranch(ends, pen) : '';
    case 'plane':
      return drawPlane(box, fields, pen, n, detail);
    case 'statistics': {
      const { x, y, w, h } = box;
      const recorder = new SvgRecorder(w, h, canvasMeasure, `s${n}`);
      drawStatistics(
        recorder,
        { h, w, x: 0, y: 0 },
        fields.data as Statistics,
        EXPORT_PAPER
      );
      return recorder.nested(x, y, w, h);
    }
    case 'chart':
      return drawChart(box, fields, pen);
    case 'formula':
      return detail
        ? drawFormulaMath(box, String(fields.latex ?? ''), n, detail)
        : drawFormula(box, String(fields.latex ?? ''));
    case 'solid':
      return drawSolid(box, fields, pen);
    case 'affine:note':
      return drawNote(box, fields, blocks);
    case MATERIAL_CARD:
      return drawMaterialCard(box, fields);
    case LINK_CARD:
      return drawLinkCard(box, fields);
    // Only the MCP viewer places a picture card. A KLIPY GIF draws nothing
    // there (Epo 2026-12-10): its terms forbid keeping a copy, and a stand-in
    // box looks wrong.
    case PICTURE_CARD:
      return fields['prop:kind'] === 'emoji'
        ? emoji(box, String(fields['prop:label'] ?? ''))
        : '';
    case 'affine:image':
      return `${rect(box, '#f1f1ef', '#d9d9d6', pen.pixel)}`;
    default:
      return '';
  }
}

function drawBrush({ x, y }: Box, fields: Fields, pen: Pen, ink: string) {
  // Bytes the board's rules took, or none.
  const points = fields.points
    ? decodeStrokePoints(fields.points as Uint8Array)
    : [];
  if (!points.length) return '';
  const width = Math.max(Number(fields.lineWidth) || 4, pen.pixel);
  const stroke = colour(fields.color, ink);
  if (points.length === 1)
    return `<circle cx="${num(x + points[0][0])}" cy="${num(y + points[0][1])}" r="${num(width / 2)}" fill="${stroke}"/>`;
  let d = '';
  let last: StrokePoint | undefined;
  for (const [i, point] of points.entries()) {
    const end = i === points.length - 1;
    if (
      last &&
      !end &&
      Math.abs(point[0] - last[0]) + Math.abs(point[1] - last[1]) < pen.pixel
    )
      continue;
    d += `${last ? 'L' : 'M'}${num(x + point[0])} ${num(y + point[1])}`;
    last = point;
  }
  return `<path d="${d}" stroke="${stroke}" stroke-width="${num(width)}"/>`;
}

/** A shape's line width: BlockSuite's own `strokeWidth` default (4) where it
 * stores none. */
const strokeWidthOf = (fields: Fields) => Number(fields.strokeWidth ?? 4);

function drawShape(box: Box, fields: Fields, pen: Pen) {
  const { h, w, x, y } = box;
  const fill = fields.filled ? colour(fields.fillColor, 'none') : 'none';
  const strokeStyle = fields.strokeStyle;
  const stroke =
    strokeStyle === 'none' ? 'none' : colour(fields.strokeColor, INK);
  const strokeWidth = Math.max(strokeWidthOf(fields), pen.pixel);
  const dash =
    strokeStyle === 'dash'
      ? ` stroke-dasharray="${num(strokeWidth * 3)} ${num(strokeWidth * 3)}"`
      : '';
  const paint = `fill="${fill}" stroke="${stroke}" stroke-width="${num(strokeWidth)}"${dash}`;
  let outline: string;
  switch (fields.shapeType) {
    case 'ellipse':
      outline = `<ellipse cx="${num(x + w / 2)}" cy="${num(y + h / 2)}" rx="${num(w / 2)}" ry="${num(h / 2)}" ${paint}/>`;
      break;
    case 'diamond':
      outline = `<path d="M${num(x + w / 2)} ${num(y)}L${num(x + w)} ${num(y + h / 2)}L${num(x + w / 2)} ${num(y + h)}L${num(x)} ${num(y + h / 2)}Z" ${paint}/>`;
      break;
    case 'triangle':
      outline = `<path d="M${num(x + w / 2)} ${num(y)}L${num(x + w)} ${num(y + h)}L${num(x)} ${num(y + h)}Z" ${paint}/>`;
      break;
    default: {
      // A `polygon` from its own corners (vendored local change 88), which
      // the board's rules have checked.
      const corners: Vec[] | undefined =
        fields.shapeType === 'polygon' && isPolygonCorners(fields.corners)
          ? fields.corners
          : POLYGON_CORNERS[
              String(fields.shapeType) as keyof typeof POLYGON_CORNERS
            ];
      if (corners) {
        outline = `<path d="${corners
          .map(
            ([fx, fy], i) =>
              `${i ? 'L' : 'M'}${num(x + fx * w)} ${num(y + fy * h)}`
          )
          .join('')}Z" ${paint}/>`;
        break;
      }
      const radius = Number(fields.radius) || 0;
      const r = radius < 1 ? Math.min(w, h) * radius : radius;
      outline = `<rect x="${num(x)}" y="${num(y)}" width="${num(w)}" height="${num(h)}" rx="${num(r)}" ${paint}/>`;
    }
  }
  const text = typeof fields.text === 'string' ? fields.text : '';
  if (!text) return outline;
  const fontSize = Number(fields.fontSize) || 20;
  const count = text.split('\n').length;
  const top = y + (h - count * fontSize * LINE_HEIGHT) / 2;
  return (
    outline +
    lines(
      { h, w, x, y: top },
      text,
      fontSize,
      colour(fields.color, INK),
      String(fields.textAlign ?? 'center')
    )
  );
}

/** Room round a shape's marks for the names beside its points. */
const MARK_ROOM = 40;

/** A shape's marks as the graph engine draws them, on its outline, and its
 * figure: its box with the box they reach. */
type ShapeMarks = { elements: GraphElement[]; figure: Box; outline: Outline };

/** A circle's or flat polygon's marks (Epo 2026-12-06, N1) and how far they
 * reach, as the board draws them over it; their labels only with `labels`,
 * as a plane card's (`drawPlane`; the MCP viewer draws them, Epo 2026-12-07);
 * null with none to draw. */
function shapeMarksOf(
  box: Box,
  fields: Fields,
  labels: boolean
): ShapeMarks | null {
  const shapeType = fields.shapeType;
  if (
    !fields.marks ||
    !isMarkedShape(shapeType) ||
    !takesMarks({ radius: Number(fields.radius) || 0, shapeType })
  )
    return null;
  const corners =
    shapeType === 'polygon' && isPolygonCorners(fields.corners)
      ? fields.corners
      : undefined;
  // On the box's edge, as the preview draws the outline.
  const outline = outlineOf({
    corners,
    h: box.h,
    marksFrame: isMarksFrame(fields.marksFrame) ? fields.marksFrame : undefined,
    shapeType,
    strokeWidth: 0,
    w: box.w,
  });
  const elements = marksToGraph(
    listOf<ShapeMark>(fields.marks),
    markTypeOf({ corners, from: fields.from, shapeType }),
    outline
  ).filter(({ type }) => labels || type !== 'text');
  if (!elements.length) return null;
  const [[sizeX, sizeY], [spanX, spanY]] = [outline.size, outline.span];
  const [kx, ky] = [sizeX / spanX, sizeY / spanY];
  const reach = marksBox(elements, [kx, ky]);
  const figure = reach
    ? unite([
        box,
        {
          h: (reach[3] - reach[1]) * ky,
          w: (reach[2] - reach[0]) * kx,
          x: box.x + box.w / 2 + reach[0] * kx,
          y: box.y + box.h / 2 - reach[3] * ky,
        },
      ])
    : box;
  return { elements, figure, outline };
}

/** SVG previews draw in scaled coordinates. Keep a manual displacement
 * in the same frame as its anchor and the figure's extent. */
function previewLabels(
  elements: GraphElement[],
  scale: number
): GraphElement[] {
  if (scale === 1 || !elements.some((e) => 'labelOffset' in e && e.labelOffset))
    return elements;
  return elements.map((e) => {
    if (!('labelOffset' in e && e.labelOffset)) return e;
    const [x, y] = e.labelOffset;
    return { ...e, labelOffset: [x * scale, y * scale] };
  });
}

/** A shape's marks over its figure, with room for their names. */
function drawShapeMarks(
  { elements, figure, outline }: ShapeMarks,
  box: Box,
  fields: Fields,
  pen: Pen,
  n: number
) {
  const k = Math.max(1 / pen.pixel, 0.5);
  const [[sizeX, sizeY], [spanX, spanY]] = [outline.size, outline.span];
  const [x, y] = [figure.x - MARK_ROOM, figure.y - MARK_ROOM];
  const [w, h] = [figure.w + MARK_ROOM * 2, figure.h + MARK_ROOM * 2];
  const [ppuX, ppuY] = [(k * sizeX) / spanX, (k * sizeY) / spanY];
  // The frame's middle, (0, 0), is the box's.
  const [mx, my] = [box.x + box.w / 2 - x, box.y + box.h / 2 - y];
  const recorder = new SvgRecorder(w * k, h * k, canvasMeasure, `m${n}`);
  drawMarks(
    recorder,
    { h: h * k, w: w * k, x: 0, y: 0 },
    { left: -(mx * k) / ppuX, ppuX, ppuY, top: (my * k) / ppuY },
    previewLabels(elements, k),
    EXPORT_PAPER,
    undefined,
    // Added shapes in the shape's own line (F1).
    {
      ink: colour(fields.strokeColor, INK),
      width: Math.max(strokeWidthOf(fields), pen.pixel) * k,
    }
  );
  return recorder.nested(x, y, w, h);
}

/** Straight from end to end, with an arrowhead where the board draws one. */
function drawConnector([from, to]: [Vec, Vec], fields: Fields, pen: Pen) {
  const width = Math.max(Number(fields.strokeWidth) || 2, pen.pixel);
  const stroke = colour(fields.stroke, INK);
  const dash =
    fields.strokeStyle === 'dot'
      ? ` stroke-linecap="round" stroke-dasharray="1 ${num(width * 2 + 2)}"`
      : fields.strokeStyle === 'dash'
        ? ' stroke-dasharray="12 12"'
        : '';
  let out = `<path${dash} d="M${num(from[0])} ${num(from[1])}L${num(to[0])} ${num(to[1])}" stroke="${stroke}" stroke-width="${num(width)}"/>`;
  const head = (tip: Vec, tail: Vec) => {
    const angle = Math.atan2(tip[1] - tail[1], tip[0] - tail[0]);
    const size = width * 3 + 6;
    const wing = (turn: number) =>
      `${num(tip[0] - size * Math.cos(angle + turn))} ${num(tip[1] - size * Math.sin(angle + turn))}`;
    return `<path d="M${wing(0.45)}L${num(tip[0])} ${num(tip[1])}L${wing(-0.45)}" stroke="${stroke}" stroke-width="${num(width)}"/>`;
  };
  if ((fields.rearEndpointStyle ?? 'Arrow') !== 'None') out += head(to, from);
  if ((fields.frontEndpointStyle ?? 'None') !== 'None') out += head(from, to);
  return out;
}

/** From the parent's side facing the child to the child's near side, as BlockSuite's
 * layouts place them (a child right of its parent, or left of it). */
function branchEnds(from: Box, to: Box): [Vec, Vec] {
  const right = to.x + to.w / 2 >= from.x + from.w / 2;
  return [
    [right ? from.x + from.w : from.x, from.y + from.h / 2],
    [right ? to.x : to.x + to.w, to.y + to.h / 2],
  ];
}

function drawBranch([from, to]: [Vec, Vec], pen: Pen) {
  const middle = (from[0] + to[0]) / 2;
  return `<path d="M${num(from[0])} ${num(from[1])}C${num(middle)} ${num(from[1])} ${num(middle)} ${num(to[1])} ${num(to[0])} ${num(to[1])}" stroke="${BRANCH}" stroke-width="${num(Math.max(3, pen.pixel))}"/>`;
}

function endPoint(end: unknown, boxById: Map<string, Box>): Vec | null {
  const { id, position } = (end ?? {}) as {
    id?: string;
    position?: number[];
  };
  if (id) {
    const box = boxById.get(id);
    if (!box) return null;
    const [rx, ry] = position ?? [0.5, 0.5];
    return [box.x + box.w * rx, box.y + box.h * ry];
  }
  return position ? [position[0], position[1]] : null;
}

/** A keyed list as checked data holds it (a plane's elements, a chart's bars and
 * lines), in order. */
const listOf = <E extends Keyed>(value: unknown) =>
  readElements(Object.entries(value as Record<string, ElementEntry<E>>));

/** The card as the graph engine draws it on the light export paper (one renderer for
 * every graph, Epo 2026-11-16), at no less than half the card's own size so its marks
 * keep a pixel. No labels or formulas without `detail`: a list preview can't lay a
 * formula out, and better none than a broken one (Epo 2026-11-08). */
function drawPlane(
  box: Box,
  fields: Fields,
  pen: Pen,
  n: number,
  detail: PreviewDetail | undefined
) {
  const { h, w, x, y } = box;
  const k = Math.max(1 / pen.pixel, 0.5);
  const all = listOf<GraphElement>(fields.elements);
  const elements = detail
    ? all
    : all.filter(({ type }) => type !== 'text' && type !== 'formula');
  const recorder = new SvgRecorder(w * k, h * k, canvasMeasure, `p${n}`);
  const plane = fields as PlaneView;
  const view = viewOfPlane(plane, k);
  drawGraph(
    recorder,
    { h: h * k, w: w * k, x: 0, y: 0 },
    view,
    {
      board: planeBoard(plane, view, w * k, h * k),
      elements: previewLabels(elements, k),
    },
    EXPORT_PAPER,
    detail?.refresh
  );
  return recorder.nested(x, y, w, h);
}

/** Bars and the axes, or the circle and its spokes. */
function drawChart(box: Box, fields: Fields, pen: Pen) {
  const ink = Math.max(2, pen.pixel);
  let out = rect(box, '#fff', '#d9d9d6', Math.max(1, pen.pixel));
  if (fields.kind === 'bar') {
    const bars = listOf<ChartBar>(fields.bars);
    const axisMax = Number(fields.axisMax);
    const slots = Math.max(bars.length, 1);
    const { base, height, left, slotW, top, width } = barPlot(
      box,
      CARD_PADS.bar,
      slots
    );
    for (const [i, bar] of bars.entries()) {
      const w = slotW * BAR_SHARE;
      const x = left + slotW * i + (slotW - w) / 2;
      const y = base - (height * Math.min(bar.value, axisMax)) / axisMax;
      out += rect({ h: base - y, w, x, y }, colour(bar.fill, 'none'), INK, ink);
    }
    out += `<path d="M${num(left)} ${num(top)}V${num(base)}H${num(left + width)}" stroke="#6f6f6c" stroke-width="${num(Math.max(1.5, pen.pixel))}"/>`;
  } else {
    const spokes = listOf<PieSpoke>(fields.spokes);
    const { cx, cy, r } = pieCircle(box, CARD_PADS.pie);
    for (const { fill, from, to } of filledSlices(spokes)) {
      const paint = colour(fill, 'none');
      if (to - from >= 360) {
        out += `<circle cx="${num(cx)}" cy="${num(cy)}" r="${num(r)}" fill="${paint}"/>`;
        continue;
      }
      const [x0, y0] = onScreen(cx, cy, r, from);
      const [x1, y1] = onScreen(cx, cy, r, to);
      out += `<path d="M${num(cx)} ${num(cy)}L${num(x0)} ${num(y0)}A${num(r)} ${num(r)} 0 ${to - from > 180 ? 1 : 0} 1 ${num(x1)} ${num(y1)}Z" fill="${paint}"/>`;
    }
    const lines = spokes
      .map(({ angle }) => {
        const [sx, sy] = onScreen(cx, cy, r, angle);
        return `M${num(cx)} ${num(cy)}L${num(sx)} ${num(sy)}`;
      })
      .join('');
    out += `<circle cx="${num(cx)}" cy="${num(cy)}" r="${num(r)}" stroke="${INK}" stroke-width="${num(ink)}"/>`;
    if (lines)
      out += `<path d="${lines}" stroke="${INK}" stroke-width="${num(ink)}"/>`;
    if (spokes.some((spoke) => spoke.arcs)) {
      const marks = new SvgRecorder(box.w, box.h, canvasMeasure);
      marks.strokeStyle = INK;
      marks.lineWidth = ink;
      marks.lineJoin = 'round';
      marks.lineCap = 'round';
      drawPieAngles(marks, spokes, cx - box.x, cy - box.y, r);
      out += marks.nested(box.x, box.y, box.w, box.h);
    }
  }
  return out;
}

/** A solid at its stored turn, as its card draws it (Epo 2026-12-05): the
 * board's rules took its form, turn, hidden edges and marks. */
function drawSolid({ h, w, x, y }: Box, fields: Fields, pen: Pen) {
  const scale = solidCardScale(w, h);
  const figure = cardFigure(
    fields.form as SolidForm,
    {
      depthAngle: Number(fields.depthAngle ?? 45),
      depthScale: Number(fields.depthScale ?? 0),
      pitch: Number(fields.pitch),
      yaw: Number(fields.yaw),
    },
    fields.hiddenEdges as HiddenEdges,
    listOf<SolidMark>(fields.marks),
    w / scale,
    h / scale
  );
  return figureSvg(
    figure,
    { ink: INK, quiet: EXPORT_PAPER.text },
    [x, y],
    pen.pixel,
    scale
  );
}

/** The LaTeX as typed, sized to the formula's box. */
function drawFormula(box: Box, latex: string) {
  const fontSize = Math.min(
    box.h * 0.6,
    box.w / Math.max(latex.length * 0.55, 1)
  );
  return `<text x="${num(box.x + box.w / 2)}" y="${num(box.y + box.h / 2)}" font-size="${num(fontSize)}" text-anchor="middle" dominant-baseline="central" fill="${INK}">${escapeText(latex)}</text>`;
}

/** The formula as KaTeX lays it out, stretched to its box as the board draws it (a
 * box of another shape stretches the glyphs too); its LaTeX until laid out. */
function drawFormulaMath(
  box: Box,
  latex: string,
  n: number,
  { refresh }: PreviewDetail
) {
  const drawn = formulaAt(latex, refresh);
  if (!drawn) return drawFormula(box, latex);
  const recorder = new SvgRecorder(drawn.w, drawn.h, canvasMeasure, `f${n}`);
  replay(recorder, drawn);
  return `<g transform="matrix(${box.w / drawn.w} 0 0 ${box.h / drawn.h} ${num(box.x)} ${num(box.y)})">${recorder}</g>`;
}

/** The note's box and a line per paragraph, cut off at its edges. */
function drawNote(box: Box, note: Fields, blocks: Record<string, Fields>) {
  const texts: string[] = [];
  const walk = (ids: unknown) => {
    for (const id of (ids as string[] | undefined) ?? []) {
      const block = blocks[id];
      if (!block) continue;
      if (typeof block['prop:text'] === 'string')
        texts.push(block['prop:text']);
      walk(block['sys:children']);
    }
  };
  walk(note['sys:children']);
  const { h, w, x, y } = box;
  const text = texts.join('\n');
  const style = ((note['prop:edgeless'] as Fields | undefined)?.style ??
    {}) as Fields;
  const background = note['prop:background'];
  const bordered = style.borderStyle !== 'none';
  // An inline note (P1/I1, Epo 2026-11-13) is its text alone, with no padding.
  if (background === 'transparent' && !style.shadowType && !bordered)
    return lines(box, text, FONT_SIZE_NOTE, '#1d1d1f', 'left');
  // A card as the board draws it: 8 by 10 px padding, its corner, the fill half
  // see-through, its border, or the hairline every shadow is drawn as here.
  const inner = { h: h - 16, w: w - 20, x: x + 10, y: y + 8 };
  const edge = bordered
    ? `stroke="#1d1d1f" stroke-opacity="0.1" stroke-width="${num(Number(style.borderSize) || 4)}"${style.borderStyle === 'dash' ? ' stroke-dasharray="6 4"' : ''}`
    : style.shadowType
      ? 'stroke="#e6e6e6" stroke-width="1"'
      : '';
  return `<rect x="${num(x)}" y="${num(y)}" width="${num(w)}" height="${num(h)}" rx="${num(Number(style.borderRadius ?? 8))}" fill="${colour(background, '#fff')}" fill-opacity="0.5" ${edge}/><svg x="${num(x)}" y="${num(y)}" width="${num(w)}" height="${num(h)}" viewBox="${num(x)} ${num(y)} ${num(w)} ${num(h)}" overflow="hidden">${lines(inner, text, FONT_SIZE_NOTE, '#1d1d1f', 'left')}</svg>`;
}

/** A placed quiz or flashcard set: its box with the title and what it is, as the
 * note card draws its paragraphs (Epo 2026-11-09). */
function drawMaterialCard(box: Box, card: Fields) {
  const what =
    card['prop:kind'] === 'flashcards'
      ? m.drawing_board_flashcards()
      : card['prop:kind'] === 'film'
        ? m.drawing_board_film()
        : m.drawing_board_quiz();
  return drawCard(box, `${String(card['prop:title'] ?? '')}\n${what}`);
}

/** A link card as its address, without the page's title or picture (the viewer
 * fetches nothing). */
function drawLinkCard(box: Box, card: Fields) {
  return drawCard(box, String(card['prop:url'] ?? '').replace(SCHEME, ''));
}
const SCHEME = /^https?:\/\//;

/** A white card with its text at the top left, cut at its edges. */
function drawCard(box: Box, text: string) {
  const { h, w, x, y } = box;
  const inner = { h: h - 16, w: w - 20, x: x + 10, y: y + 8 };
  return `<rect x="${num(x)}" y="${num(y)}" width="${num(w)}" height="${num(h)}" rx="6" fill="#fff" stroke="#e6e6e6" stroke-width="1"/><svg x="${num(x)}" y="${num(y)}" width="${num(w)}" height="${num(h)}" viewBox="${num(x)} ${num(y)} ${num(w)} ${num(h)}" overflow="hidden">${lines(inner, text, FONT_SIZE_NOTE, '#1d1d1f', 'left')}</svg>`;
}

/** An emoji filling its box, as the picture card draws it. */
function emoji({ h, w, x, y }: Box, label: string) {
  if (!label) return '';
  return `<text x="${num(x + w / 2)}" y="${num(y + h / 2)}" font-size="${num(Math.min(w, h) * 0.8)}" text-anchor="middle" dominant-baseline="central" fill="${INK}" stroke="none">${escapeText(label)}</text>`;
}

function lines(
  { w, x, y }: Box,
  text: string,
  fontSize: number,
  fill: string,
  align: string
) {
  if (!text) return '';
  const anchor =
    align === 'left' ? 'start' : align === 'right' ? 'end' : 'middle';
  const at = align === 'left' ? x : align === 'right' ? x + w : x + w / 2;
  const step = fontSize * LINE_HEIGHT;
  const spans = text
    .split('\n')
    .map(
      (line, i) =>
        `<tspan x="${num(at)}" y="${num(y + step * i + step / 2)}">${escapeText(line)}</tspan>`
    )
    .join('');
  return `<text font-size="${num(fontSize)}" text-anchor="${anchor}" dominant-baseline="central" fill="${fill}" stroke="none">${spans}</text>`;
}

function rect(box: Box, fill: string, stroke: string, width: number) {
  return `<rect x="${num(box.x)}" y="${num(box.y)}" width="${num(box.w)}" height="${num(box.h)}" fill="${fill}" stroke="${stroke}" stroke-width="${num(width)}"/>`;
}

/** A board colour as the light theme shows it. */
function colour(value: unknown, fallback: string): string {
  if (typeof value === 'string')
    return value === 'transparent' || !SAFE_COLOUR.test(value)
      ? fallback
      : value;
  if (value && typeof value === 'object') {
    const { light, normal } = value as { light?: unknown; normal?: unknown };
    return colour(normal ?? light, fallback);
  }
  return fallback;
}
const SAFE_COLOUR = /^(#[0-9a-f]{3,8}|[a-z]+|rgba?\([\d\s.,%]+\))$/i;

/** Whether two boxes meet, edges included. */
const overlaps = (a: Box, b: Box) =>
  a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;

/** The blocks on the canvas, read once per preview: the page's (notes) and the
 * surface's (pictures, cards), not a note's. */
function onCanvas(blocks: Record<string, Fields>) {
  return new Set(
    Object.values(blocks).flatMap((block) =>
      block['sys:flavour'] === 'affine:page' ||
      block['sys:flavour'] === 'affine:surface'
        ? (block['sys:children'] as string[])
        : []
    )
  );
}

function boxOf(xywh: unknown): Box {
  const [x, y, w, h] = JSON.parse(String(xywh)) as number[];
  return { h, w, x, y };
}

const num = (value: number) => Math.round(value * 100) / 100;

const escapeText = (text: string) =>
  text.replace(
    /[&<>"]/g,
    (char) =>
      ({ '"': '&quot;', '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char] ?? char
  );
