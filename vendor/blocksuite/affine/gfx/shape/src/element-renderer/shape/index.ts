import {
  type CanvasRenderer,
  type ElementRenderer,
  ElementRendererExtension,
  type RoughCanvas,
} from '@blocksuite/affine-block-surface';
import {
  getFontMetrics,
  getFontString,
  getLineWidth,
  isRTL,
  measureTextInDOM,
  wrapTextDeltas,
} from '@blocksuite/affine-gfx-text';
import type {
  LocalShapeElementModel,
  ShapeElementModel,
  ShapeType,
} from '@blocksuite/affine-model';
import {
  DefaultTheme,
  shapeMarksReach,
  TextAlign,
} from '@blocksuite/affine-model';
import type { IBound, IVec, XYWH } from '@blocksuite/global/gfx';
import { Bound } from '@blocksuite/global/gfx';
import { deltaInsertsToChunks } from '@blocksuite/std/inline';

import { diamond } from './diamond.js';
import { ellipse } from './ellipse.js';
import { polygon } from './polygon.js';
import { rect } from './rect.js';
import { triangle } from './triangle.js';
import { type Colors, horizontalOffset, verticalOffset } from './utils.js';

const shapeRenderers: Record<
  ShapeType,
  (
    model: ShapeElementModel | LocalShapeElementModel,
    ctx: CanvasRenderingContext2D,
    matrix: DOMMatrix,
    renderer: CanvasRenderer,
    rc: RoughCanvas,
    colors: Colors
  ) => void
> = {
  diamond,
  rect,
  triangle,
  ellipse,
  // Capy (local change 46)
  rightTriangle: polygon,
  parallelogram: polygon,
  trapezium: polygon,
  pentagon: polygon,
  hexagon: polygon,
  // Capy (local change 88)
  polygon,
};

/** Capy (local change 87): what draws a shape's marks, which the board sets.
 * It draws in the shape's frame: its box inside half the stroke, turned with
 * it (set here, as `rect` leaves another frame behind). Local change 89:
 * `extent` says where they reach, their box `[x, y, w, h]` in the shape's
 * unrotated frame relative to its top left, in board units (it may start
 * before 0 or end past the box); the shape's figure is its box with it (the
 * selection box, resizing, the grid and culling take it). It is read each
 * frame the shape is in view and on each pointer move over it, so it keeps
 * its answer while nothing it reads changes, and it must not read
 * `elementBound`, which reads it. `hit` says whether a point in that frame,
 * in board units, is on a mark at the view's `zoom`: a press there takes the
 * shape, and none elsewhere in the figure does. Kept by the model
 * (`shapeMarksReach`). */
export const shapeMarksPainter: {
  paint:
    | ((
        model: ShapeElementModel,
        ctx: CanvasRenderingContext2D,
        renderer: CanvasRenderer
      ) => void)
    | null;
  extent?: (model: ShapeElementModel) => XYWH | null;
  hit?: (model: ShapeElementModel, point: IVec, zoom: number) => boolean;
} = {
  paint: null,
  get extent() {
    return shapeMarksReach.extent ?? undefined;
  },
  set extent(extent) {
    shapeMarksReach.extent = extent ?? null;
  },
  get hit() {
    return shapeMarksReach.hit ?? undefined;
  },
  set hit(hit) {
    shapeMarksReach.hit = hit ?? null;
  },
};

export const shape: ElementRenderer<ShapeElementModel> = (
  model,
  ctx,
  matrix,
  renderer,
  rc
) => {
  const color = renderer.getColorValue(
    model.color,
    DefaultTheme.shapeTextColor,
    true
  );
  const fillColor = renderer.getColorValue(
    model.fillColor,
    DefaultTheme.shapeFillColor,
    true
  );
  const strokeColor = renderer.getColorValue(
    model.strokeColor,
    DefaultTheme.shapeStrokeColor,
    true
  );
  const colors = { color, fillColor, strokeColor };

  // Capy (local change 87): the renderers move `matrix`, so a marked shape's
  // is kept first.
  const marked = model.marksCount ? DOMMatrix.fromMatrix(matrix) : null;

  shapeRenderers[model.shapeType](model, ctx, matrix, renderer, rc, colors);

  // Capy (local change 87): the board's marks, over the shape and under its
  // text.
  if (marked && shapeMarksPainter.paint) {
    const [, , w, h] = model.deserializedXYWH;
    const offset = Math.max(model.strokeWidth, 0) / 2;
    const [cx, cy] = [w / 2 - offset, h / 2 - offset];
    ctx.save();
    ctx.setTransform(
      marked
        .translateSelf(offset + cx, offset + cy)
        .rotateSelf(model.rotate)
        .translateSelf(-cx, -cy)
    );
    shapeMarksPainter.paint(model, ctx, renderer);
    ctx.restore();
  }

  if (model.textDisplay) {
    renderText(model, ctx, colors);
  }
};

export const ShapeElementRendererExtension = ElementRendererExtension(
  'shape',
  shape
);

export * from './utils';

function renderText(
  model: ShapeElementModel | LocalShapeElementModel,
  ctx: CanvasRenderingContext2D,
  { color }: Colors
) {
  const {
    x,
    y,
    text,
    fontSize,
    fontFamily,
    fontWeight,
    textAlign,
    w,
    h,
    textVerticalAlign,
    padding,
  } = model;
  if (!text) return;

  const [verticalPadding, horPadding] = padding;
  const font = getFontString(model);
  const { lineGap, lineHeight } = measureTextInDOM(
    fontFamily,
    fontSize,
    fontWeight
  );
  const metrics = getFontMetrics(fontFamily, fontSize, fontWeight);
  const lines =
    typeof text === 'string'
      ? [text.split('\n').map(line => ({ insert: line }))]
      : deltaInsertsToChunks(wrapTextDeltas(text, font, w - horPadding * 2));
  const horOffset = horizontalOffset(model.w, model.textAlign, horPadding);
  const vertOffset =
    verticalOffset(
      lines,
      lineHeight + lineGap,
      h,
      textVerticalAlign,
      verticalPadding
    ) +
    metrics.fontBoundingBoxAscent +
    lineGap / 2;
  let maxLineWidth = 0;

  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textAlign = textAlign;
  ctx.textBaseline = 'alphabetic';

  for (const [lineIndex, line] of lines.entries()) {
    for (const delta of line) {
      const str = delta.insert;
      const rtl = isRTL(str);
      const shouldTemporarilyAttach = rtl && !ctx.canvas.isConnected;
      if (shouldTemporarilyAttach) {
        // to correctly render RTL text mixed with LTR, we have to append it
        // to the DOM
        document.body.append(ctx.canvas);
      }

      if (ctx.canvas.dir !== (rtl ? 'rtl' : 'ltr')) {
        ctx.canvas.setAttribute('dir', rtl ? 'rtl' : 'ltr');
      }

      ctx.fillText(
        str,
        // 0.5 is the dom editor padding to make the text align with the DOM text
        horOffset + 0.5,
        lineIndex * lineHeight + vertOffset
      );

      maxLineWidth = Math.max(maxLineWidth, getLineWidth(str, font));

      if (shouldTemporarilyAttach) {
        ctx.canvas.remove();
      }
    }
  }

  const offsetX =
    model.textAlign === TextAlign.Center
      ? (w - maxLineWidth) / 2
      : model.textAlign === TextAlign.Left
        ? horOffset
        : horOffset - maxLineWidth;
  const offsetY = vertOffset - lineHeight + verticalPadding / 2;

  const bound = new Bound(
    x + offsetX,
    y + offsetY,
    maxLineWidth,
    lineHeight * lines.length
  ) as IBound;

  bound.rotate = model.rotate ?? 0;
  model.textBound = bound;
}
