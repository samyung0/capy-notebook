import {
  getSurfaceComponent,
  type Options,
  type RoughCanvas,
  ToolOverlay,
} from '@blocksuite/affine-block-surface';
import {
  type Color,
  DefaultTheme,
  getShapeSize,
  type ShapeStyle,
} from '@blocksuite/affine-model';
import { ThemeProvider } from '@blocksuite/affine-shared/services';
import type { XYWH } from '@blocksuite/global/gfx';
import { assertType } from '@blocksuite/global/utils';
import type { GfxController } from '@blocksuite/std/gfx';
import { effect } from '@preact/signals-core';

import { SHAPE_OVERLAY_HEIGHT, SHAPE_OVERLAY_WIDTH } from '../consts';
import type { ShapeTool, ShapeToolOption } from '../shape-tool';
import { ShapeFactory } from './factory';
import type { Shape } from './shape';

// Capy (local change 41): the shape following the pointer is centred on it, as a
// shape dragged from the toolbar is, and a click places it there (ShapeTool.click).
// AFFiNE hung it from the pointer by its top-left corner.
// Local change 46 sizes it as the click places it (`getShapeSize`), local
// change 88 at the tool's own size when it has one (a `polygon`).
function centredOn(x: number, y: number, [w, h]: [number, number]): XYWH {
  return [x - w / 2, y - h / 2, w, h];
}

/** Capy (local change 88): the size a click places the tool's shape at. */
const sizeOf = ({ shapeName, size }: ShapeToolOption): [number, number] =>
  size ?? getShapeSize(shapeName);

export class ShapeOverlay extends ToolOverlay {
  shape: Shape;

  /** Capy (local change 88): the size the shape is drawn at. */
  private size: [number, number];

  constructor(
    gfx: GfxController,
    tool: ShapeToolOption,
    options: Options,
    style: {
      shapeStyle: ShapeStyle;
      fillColor: Color;
      strokeColor: Color;
    }
  ) {
    super(gfx);
    const xywh = [
      this.x,
      this.y,
      SHAPE_OVERLAY_WIDTH,
      SHAPE_OVERLAY_HEIGHT,
    ] as XYWH;
    const { shapeStyle, fillColor, strokeColor } = style;
    const fill = this.gfx.std
      .get(ThemeProvider)
      .getColorValue(fillColor, DefaultTheme.shapeFillColor, true);
    const stroke = this.gfx.std
      .get(ThemeProvider)
      .getColorValue(strokeColor, DefaultTheme.shapeStrokeColor, true);

    options.fill = fill;
    options.stroke = stroke;

    this.size = sizeOf(tool);
    this.shape = ShapeFactory.createShape(
      xywh,
      tool.shapeName,
      options,
      shapeStyle,
      tool.corners
    );
    this.disposables.add(
      effect(() => {
        const currentTool = this.gfx.tool.currentTool$.value;

        if (currentTool?.toolName !== 'shape') return;

        assertType<ShapeTool>(currentTool);

        const { activatedOption } = currentTool;
        const newOptions = {
          ...options,
        };

        this.size = sizeOf(activatedOption);
        const xywh = centredOn(this.x, this.y, this.size);
        this.shape = ShapeFactory.createShape(
          xywh,
          activatedOption.shapeName,
          newOptions,
          shapeStyle,
          activatedOption.corners
        );

        const surface = getSurfaceComponent(this.gfx.std);
        surface?.refresh();
      })
    );
  }

  override render(ctx: CanvasRenderingContext2D, rc: RoughCanvas): void {
    ctx.globalAlpha = this.globalAlpha;
    this.shape.xywh = centredOn(this.x, this.y, this.size);
    this.shape.draw(ctx, rc);
  }
}
