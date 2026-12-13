import { ShapeElementModel, shapeMarksReach } from '@blocksuite/affine-model';
import { Bound } from '@blocksuite/global/gfx';
import {
  GfxElementModelView,
  GfxViewInteractionExtension,
} from '@blocksuite/std/gfx';

import { normalizeShapeBound } from './element-renderer';
import { mountShapeTextEditor } from './text/edgeless-shape-text-editor';

export class ShapeElementView extends GfxElementModelView<ShapeElementModel> {
  static override type: string = 'shape';

  override onCreated(): void {
    super.onCreated();

    this._initDblClickToEdit();
  }

  private _initDblClickToEdit(): void {
    this.on('dblclick', () => {
      const edgeless = this.std.view.getBlock(this.std.store.root!.id);

      if (
        edgeless &&
        !this.model.isLocked() &&
        this.model instanceof ShapeElementModel
      ) {
        mountShapeTextEditor(this.model, edgeless);
      }
    });
  }
}

export const ShapeViewInteraction =
  GfxViewInteractionExtension<ShapeElementView>(ShapeElementView.type, {
    handleResize: () => {
      return {
        onResizeMove({ newBound, model }) {
          const normalizedBound = normalizeShapeBound(model, newBound);

          // Capy (local change 98): keep the last size the construction fits.
          if (
            model.marksCount &&
            shapeMarksReach.resize?.(model, normalizedBound, false) === false
          ) return;
          model.xywh = normalizedBound.serialize();
        },
        onResizeEnd(context) {
          const { model } = context;
          if (
            model.marksCount &&
            shapeMarksReach.resize?.(model, Bound.deserialize(model.xywh), true) === false
          ) {
            model.xywh = model.yMap.get('xywh') as typeof model.xywh;
          }
          context.default(context);
        },
      };
    },
  });
