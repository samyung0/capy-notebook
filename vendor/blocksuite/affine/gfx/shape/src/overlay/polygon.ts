// Capy (local change 46): the cursor preview of the board's polygons; local
// change 88 a `polygon`'s from the corners it is given.
import type { RoughCanvas } from '@blocksuite/affine-block-surface';
import { cornersOf } from '@blocksuite/affine-model';

import { Shape } from './shape';
import { drawGeneralShape } from './utils';

export class PolygonShape extends Shape {
  draw(ctx: CanvasRenderingContext2D, rc: RoughCanvas): void {
    if (this.shapeStyle === 'Scribbled') {
      const [x, y, w, h] = this.xywh;
      rc.polygon(
        (
          cornersOf({ corners: this.corners, shapeType: this.type }) ?? []
        ).map(([fx, fy]) => [
          x + fx * w,
          y + fy * h,
        ]),
        this.options
      );
    } else {
      drawGeneralShape(ctx, this.type, this.xywh, this.options, this.corners);
    }
  }
}
