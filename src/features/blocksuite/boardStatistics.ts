import {
  DefaultTool,
  type ElementRenderer,
  ElementRendererExtension,
  elementsCtorMap,
} from '@blocksuite/affine/blocks/surface';
import {
  type Bound,
  getPointsFromBoundWithRotation,
  type IVec,
  linePolygonIntersects,
  pointInPolygon,
  polygonNearestPoint,
  type SerializedXYWH,
} from '@blocksuite/affine/global/gfx';

import {
  field,
  type GfxController,
  GfxElementModelView,
  GfxPrimitiveElementModel,
  GfxViewInteractionExtension,
} from '@blocksuite/affine/std/gfx';

import { cardPaper } from './boardData';
import { holdBoardViewer } from './boardEditorShell';
import { refusesAdds } from './boardFull';
import { drawCard } from './cardBitmap';
import type { Statistics, StatisticsKind } from './statisticsData';
import { drawStatistics } from './statisticsPaint';
import type { StatisticsOpener } from './useStatisticsEditor';

export class StatisticsElementModel extends GfxPrimitiveElementModel<{
  index: string;
  data: Statistics;
  rotate: number;
  seed: number;
  xywh: SerializedXYWH;
}> {
  get type() {
    return 'statistics';
  }
  /** A turned card answers by its turned corners, as a plane's. */
  override containsBound(bounds: Bound) {
    return getPointsFromBoundWithRotation(this).some((point) =>
      bounds.containsPoint(point)
    );
  }

  /** The eraser leaves a card alone (vendored local change 30). */
  get erasable() {
    return false;
  }

  override getLineIntersections(start: IVec, end: IVec) {
    return linePolygonIntersects(
      start,
      end,
      getPointsFromBoundWithRotation(this)
    );
  }

  override getNearestPoint(point: IVec) {
    return polygonNearestPoint(
      getPointsFromBoundWithRotation(this),
      point
    ) as IVec;
  }

  override includesPoint(x: number, y: number) {
    return pointInPolygon([x, y], getPointsFromBoundWithRotation(this));
  }

  // Keep the edges and their counts together across edits and undo.
  @field()
  accessor data!: Statistics;
  @field(0)
  accessor rotate = 0;
  @field()
  accessor xywh: SerializedXYWH = '[0,0,600,360]';
}
Object.assign(elementsCtorMap, { statistics: StatisticsElementModel });

const renderer: ElementRenderer<StatisticsElementModel> = (
  model,
  ctx,
  matrix,
  canvas
) => {
  const [, , w, h] = model.deserializedXYWH;
  ctx.setTransform(
    matrix
      .translateSelf(w / 2, h / 2)
      .rotateSelf(model.rotate)
      .translateSelf(-w / 2, -h / 2)
  );
  const paper = cardPaper(canvas.getColorScheme());
  drawCard(canvas, model, ctx, w, h, [model.data, w, h, paper], (target) =>
    drawStatistics(target, { h, w, x: 0, y: 0 }, model.data, paper)
  );
};

const editors = new WeakMap<GfxController, StatisticsOpener>();

export function bindStatistics(gfx: GfxController, open: StatisticsOpener) {
  editors.set(gfx, open);
  return () => editors.delete(gfx);
}
export const canEditStatistics = (gfx: GfxController) =>
  editors.has(gfx) && !gfx.doc.readonly;

type Target = StatisticsElementModel | { kind: StatisticsKind; box: Bound };

/** The editor keeps an uncommitted draft. Recheck the same board, edit
 * permission, selection target and original data immediately before writing. */
export function editStatistics(gfx: GfxController, target: Target) {
  const open = editors.get(gfx);
  const board = gfx.std.host.closest('.capy-board');
  if (
    !open ||
    gfx.doc.readonly ||
    !board ||
    board.hasAttribute('data-editor-open')
  )
    return false;
  if (target instanceof StatisticsElementModel && target.isLocked())
    return false;
  const initial =
    target instanceof StatisticsElementModel ? target.data : target.kind;
  const before = JSON.stringify(initial);
  board.setAttribute('data-editor-open', '');
  gfx.std.event.endClickRun();
  let active = true;
  const close = () => {
    if (!active) return;
    active = false;
    board.removeAttribute('data-editor-open');
    release();
    dismiss();
  };
  const release = holdBoardViewer(gfx, close);
  const dismiss = open({
    initial,
    onCancel: close,
    onSave: (data) => {
      if (
        !active ||
        editors.get(gfx) !== open ||
        gfx.doc.readonly ||
        !board.isConnected
      )
        return false;
      let id: string | undefined;
      if (target instanceof StatisticsElementModel) {
        if (
          gfx.getElementById(target.id) !== target ||
          target.isLocked() ||
          JSON.stringify(target.data) !== before
        )
          return false;
        gfx.doc.captureSync();
        target.surface.store.transact(() => {
          target.data = data;
        });
        id = target.id;
      } else {
        // The board-full toast says why. The draft is not stale, so the
        // dialog keeps it with Save enabled.
        if (refusesAdds(gfx.doc)) return true;
        gfx.doc.captureSync();
        id = gfx.surface?.addElement({
          data,
          type: 'statistics',
          xywh: target.box.serialize(),
        });
        if (!id) return false;
      }
      gfx.doc.captureSync();
      close();
      gfx.tool.setTool(DefaultTool);
      gfx.selection.set({ editing: false, elements: [id] });
      return true;
    },
  });
  return true;
}
class StatisticsView extends GfxElementModelView<StatisticsElementModel> {
  static override type = 'statistics';
  override onCreated() {
    super.onCreated();
    this.on('dblclick', () => {
      editStatistics(this.gfx, this.model);
    });
  }
}
export const statisticsExtensions = [
  ElementRendererExtension('statistics', renderer),
  StatisticsView,
  GfxViewInteractionExtension<StatisticsView>('statistics', {
    resizeConstraint: {
      maxHeight: 4000,
      maxWidth: 4000,
      minHeight: 60,
      minWidth: 100,
    },
  }),
];
