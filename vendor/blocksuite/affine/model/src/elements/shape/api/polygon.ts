// Capy (local change 46): the board's polygon shapes (POLYGON_SHAPES), built as
// diamond.ts is from a polygon's corners. Local change 88: a `polygon` shape
// reads its own (`corners`), so every method takes the corners from the
// element it is given.
import type { IBound, IVec } from '@blocksuite/global/gfx';
import {
  Bound,
  getCenterAreaBounds,
  getPointsFromBoundWithRotation,
  linePolygonIntersects,
  pointInPolygon,
  PointLocation,
  pointOnPolygonStoke,
  polygonGetPointTangent,
  polygonNearestPoint,
  rotatePoints,
} from '@blocksuite/global/gfx';
import type { PointTestOptions } from '@blocksuite/std/gfx';

import { DEFAULT_CENTRAL_AREA_RATIO } from '../../../consts/index.js';
import type { ShapeElementModel } from '../shape.js';

type Corners = [number, number][];
/** What a polygon's corners are read from: a shape, or a bound that carries
 * them (a preview of one). */
type Cornered = { corners?: unknown };

/** The corners laid on a box. */
const cornersOn = (corners: Corners, { x, y, w, h }: IBound): IVec[] =>
  corners.map(([fx, fy]) => [x + fx * w, y + fy * h]);

/** Capy (local change 88): traces corners laid on `bound` as the current path,
 * turned by its `rotate` about its middle, as a polygon's `draw` does. */
export function tracePolygon(
  ctx: CanvasRenderingContext2D,
  corners: Corners,
  bound: IBound
) {
  const { x, y, w, h, rotate = 0 } = bound;
  const cx = x + w / 2;
  const cy = y + h / 2;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((rotate * Math.PI) / 180);
  ctx.translate(-cx, -cy);

  ctx.beginPath();
  cornersOn(corners, bound).forEach(([px, py], i) => {
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  });
  ctx.closePath();

  ctx.restore();
}

export function polygon(cornersOf: (shape: Cornered) => Corners) {
  /** The element's corners on a box, which getPointsFromBoundWithRotation
   * hands a copy of its bound. */
  const pointsOf =
    (shape: Cornered) =>
    (bound: IBound): IVec[] =>
      cornersOn(cornersOf(shape), bound);

  return {
    points(bound: IBound & Cornered) {
      return pointsOf(bound)(bound);
    },
    draw(ctx: CanvasRenderingContext2D, bound: IBound & Cornered) {
      tracePolygon(ctx, cornersOf(bound), bound);
    },

    includesPoint(
      this: ShapeElementModel,
      x: number,
      y: number,
      options: PointTestOptions
    ) {
      const points = pointsOf(this);
      const point: IVec = [x, y];
      const shape = getPointsFromBoundWithRotation(this, points);

      let hit = pointOnPolygonStoke(
        point,
        shape,
        (options?.hitThreshold ?? 1) / (options.zoom ?? 1)
      );

      if (!hit) {
        if (!options.ignoreTransparent || this.filled) {
          hit = pointInPolygon(point, shape);
        } else {
          const text = this.text;
          if (!text || !text.length) {
            const centralBounds = getCenterAreaBounds(
              this,
              DEFAULT_CENTRAL_AREA_RATIO
            );
            hit = pointInPolygon(
              point,
              getPointsFromBoundWithRotation(centralBounds, points)
            );
          } else if (this.textBound) {
            hit = pointInPolygon(
              point,
              getPointsFromBoundWithRotation(
                this,
                () => Bound.from(this.textBound!).points
              )
            );
          }
        }
      }

      return hit;
    },

    containsBound(bounds: Bound, element: ShapeElementModel) {
      return getPointsFromBoundWithRotation(element, pointsOf(element)).some(
        point => bounds.containsPoint(point)
      );
    },

    getNearestPoint(point: IVec, element: ShapeElementModel) {
      return polygonNearestPoint(
        getPointsFromBoundWithRotation(element, pointsOf(element)),
        point
      );
    },

    getLineIntersections(start: IVec, end: IVec, element: ShapeElementModel) {
      return linePolygonIntersects(
        start,
        end,
        getPointsFromBoundWithRotation(element, pointsOf(element))
      );
    },

    getRelativePointLocation(position: IVec, element: ShapeElementModel) {
      const bound = Bound.deserialize(element.xywh);
      const point = bound.getRelativePoint(position);
      let shape = pointsOf(element)(bound);
      shape.push(point);

      shape = rotatePoints(shape, bound.center, element.rotate);
      const rotatePoint = shape.pop() as IVec;
      const tangent = polygonGetPointTangent(shape, rotatePoint);
      return new PointLocation(rotatePoint, tangent);
    },
  };
}
