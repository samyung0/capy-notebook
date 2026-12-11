import { POLYGON_SHAPES, ShapeType } from '../../../consts/shape.js';
import { diamond } from './diamond.js';
import { ellipse } from './ellipse.js';
import { polygon } from './polygon.js';
import { rect } from './rect.js';
import { triangle } from './triangle.js';

export { tracePolygon } from './polygon.js';

/** Capy (local change 46): a named polygon, its corners fixed. */
const named = (type: ShapeType) => polygon(() => POLYGON_SHAPES[type]!);

export const shapeMethods: Record<ShapeType, typeof rect> = {
  rect,
  triangle,
  ellipse,
  diamond,
  // Capy (local change 46)
  rightTriangle: named(ShapeType.RightTriangle),
  parallelogram: named(ShapeType.Parallelogram),
  trapezium: named(ShapeType.Trapezium),
  pentagon: named(ShapeType.Pentagon),
  hexagon: named(ShapeType.Hexagon),
  // Capy (local change 88): its own corners, none when it holds no list.
  polygon: polygon(({ corners }) =>
    Array.isArray(corners) ? (corners as [number, number][]) : []
  ),
};
