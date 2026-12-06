import type { Options } from '@blocksuite/affine-block-surface';
import {
  POLYGON_SHAPES,
  type ShapeStyle,
  ShapeType,
} from '@blocksuite/affine-model';
import type { XYWH } from '@blocksuite/global/gfx';

import { DiamondShape } from './diamond';
import { EllipseShape } from './ellipse';
import { PolygonShape } from './polygon';
import { RectShape } from './rect';
import { RoundedRectShape } from './rounded-rect';
import type { Shape } from './shape';
import { TriangleShape } from './triangle';

export class ShapeFactory {
  static createShape(
    xywh: XYWH,
    type: string,
    options: Options,
    shapeStyle: ShapeStyle,
    // Capy (local change 87): a `polygon`'s own corners.
    corners?: [number, number][]
  ): Shape {
    switch (type) {
      case 'rect':
        return new RectShape(xywh, type, options, shapeStyle);
      case 'triangle':
        return new TriangleShape(xywh, type, options, shapeStyle);
      case 'diamond':
        return new DiamondShape(xywh, type, options, shapeStyle);
      case 'ellipse':
        return new EllipseShape(xywh, type, options, shapeStyle);
      case 'roundedRect':
        return new RoundedRectShape(xywh, type, options, shapeStyle);
      default:
        // Capy (local change 46): the board's polygons (87: and a `polygon`).
        if (POLYGON_SHAPES[type] || type === ShapeType.Polygon)
          return new PolygonShape(xywh, type, options, shapeStyle, corners);
        throw new Error(`Unknown shape type: ${type}`);
    }
  }
}
