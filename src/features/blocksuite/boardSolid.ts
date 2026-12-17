import {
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
  observe,
} from '@blocksuite/affine/std/gfx';
import * as Y from 'yjs';
import {
  type ElementEntry,
  keyedElements,
  readElements,
  writeElements,
} from '@/features/graph/keyed';
import {
  cardFigure,
  DEFAULT_TURN,
  type Figure,
  type HiddenEdges,
  type Turn,
} from '@/features/solid/figure';
import {
  newForm,
  type SolidForm,
  type SolidKind,
  type SolidMark,
} from '@/features/solid/form';
import {
  paintFigure,
  type SolidInk,
  solidCardScale,
} from '@/features/solid/paint';
import { m } from '@/i18n';
import { cardPaper, type Paper } from './boardData';

export const SOLID_KIND_NAMES: Record<SolidKind, () => string> = {
  cone: m.drawing_board_solid_cone,
  cube: m.drawing_board_solid_cube,
  cuboid: m.drawing_board_solid_cuboid,
  cylinder: m.drawing_board_solid_cylinder,
  frustum: m.drawing_board_solid_frustum,
  hemisphere: m.drawing_board_solid_hemisphere,
  prism: m.drawing_board_solid_prism,
  pyramid: m.drawing_board_solid_pyramid,
  rectangularPyramid: m.drawing_board_solid_rectangular_pyramid,
  sphere: m.drawing_board_solid_sphere,
  surface: m.drawing_board_solid_surface,
  triangularPyramid: m.drawing_board_solid_triangular_pyramid,
};
export const HIDDEN_EDGE_NAMES: Record<HiddenEdges, () => string> = {
  dashed: m.drawing_board_solid_dashed,
  hidden: m.drawing_board_solid_hidden,
  shown: m.drawing_board_solid_shown,
};

/** A solid card's lines in a paper's colours. */
export const solidInk = (paper: Paper): SolidInk => ({
  ink: paper.ink,
  quiet: paper.text,
});

/** What the editor adds (names, points, segments, angles, lengths), one entry
 * per id as the plane's elements are kept (Epo 2026-11-16, D10), so two
 * people's marks both stay. */
type Entries = Y.Map<ElementEntry<SolidMark>>;

/** A change to the marks reaches no field, so the card says so itself: the
 * renderer and an open editor draw again. */
function observeMarks(
  event: Y.YEvent<Entries> | null,
  solid: SolidElementModel,
  transaction: Y.Transaction | null
) {
  solid.forgetMarks();
  if (!(event && transaction)) return;
  solid.surface.elementUpdated.next({
    id: solid.id,
    local: transaction.local,
    oldValues: {},
    props: { marks: solid.marks },
  });
}

/** A 3D solid (Epo 2026-12-05, B1/R1/P1; 2026-12-06, C1): its parts stacked
 * face to face, its turn, how its hidden edges show and what was added to it,
 * drawn as a still picture at that turn. It moves, scales and turns flat on
 * the page as every card does; the turn changes only in its editor. */
export class SolidElementModel extends GfxPrimitiveElementModel<{
  form: SolidForm;
  hiddenEdges: HiddenEdges;
  index: string;
  marks: Entries;
  depthScale: number;
  depthAngle: number;
  pitch: number;
  rotate: number;
  seed: number;
  xywh: SerializedXYWH;
  yaw: number;
}> {
  get type() {
    return 'solid';
  }

  /** A pasted or new card's marks, plain or as the clipboard serialized them,
   * become the stored map, as a plane's elements do. */
  static propsToY(props: Record<string, unknown>) {
    if (props.marks && !(props.marks instanceof Y.Map)) {
      const entries: Entries = new Y.Map();
      for (const [id, entry] of Object.entries(
        props.marks as Record<string, ElementEntry<SolidMark>>
      ))
        entries.set(id, entry);
      props.marks = entries;
    }
    return props;
  }

  /** The marks in order, read once per change to the map. */
  #list: SolidMark[] | null = null;
  get markList() {
    this.#list ??= readElements(this.marks.entries());
    return this.#list;
  }
  forgetMarks() {
    this.#list = null;
  }
  /** Makes the card hold `next`, writing only the marks that changed. */
  writeMarks(next: SolidMark[]) {
    this.surface.store.transact(() => writeElements(this.marks, next));
  }

  /** The card's drawing at its size, kept while nothing it is drawn from
   * changes: the board draws every frame of a pan. */
  #drawn: { figure: Figure; from: unknown[] } | null = null;
  figureAt(w: number, h: number, turn: Turn = this) {
    const from = [
      this.form,
      turn.yaw,
      turn.pitch,
      turn.depthAngle,
      turn.depthScale,
      this.hiddenEdges,
      this.markList,
      w,
      h,
    ];
    if (this.#drawn?.from.every((value, i) => value === from[i]))
      return this.#drawn.figure;
    const figure = cardFigure(
      this.form,
      turn,
      this.hiddenEdges,
      this.markList,
      w,
      h
    );
    this.#drawn = { figure, from };
    return figure;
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

  @field()
  accessor form: SolidForm = newForm('cuboid');

  @field()
  accessor hiddenEdges: HiddenEdges = 'dashed';

  @observe(observeMarks)
  @field()
  accessor marks: Entries = new Y.Map();

  @field()
  accessor depthAngle = 45;

  @field()
  accessor depthScale = 0;

  @field()
  accessor pitch = DEFAULT_TURN.pitch;

  @field(0)
  accessor rotate = 0;

  @field()
  accessor xywh: SerializedXYWH = '[0,0,16,16]';

  @field()
  accessor yaw = DEFAULT_TURN.yaw;
}

// The surface builds its elements from this map when a board opens.
Object.assign(elementsCtorMap, { solid: SolidElementModel });

const solidRenderer: ElementRenderer<SolidElementModel> = (
  model,
  ctx,
  matrix,
  renderer
) => {
  const [, , w, h] = model.deserializedXYWH;
  // Turned round its middle, as a plane card is.
  ctx.setTransform(
    matrix
      .translateSelf(w / 2, h / 2)
      .rotateSelf(model.rotate)
      .translateSelf(-w / 2, -h / 2)
  );
  paintSolidCard(ctx, model, cardPaper(renderer.getColorScheme()), model);
};

/** The editor preview supplies its unsaved turn and the board supplies its stored one. */
export function paintSolidCard(
  ctx: CanvasRenderingContext2D,
  model: SolidElementModel,
  paper: Paper,
  turn: Turn
) {
  const [, , w, h] = model.deserializedXYWH;
  const scale = solidCardScale(w, h);
  paintFigure(
    ctx,
    model.figureAt(w / scale, h / scale, turn),
    solidInk(paper),
    scale
  );
}

/** The full-screen editor, set by its module so this one stays light. */
let openEditor: (gfx: GfxController, model: SolidElementModel) => void = () =>
  undefined;
export function setSolidEditor(open: typeof openEditor) {
  openEditor = open;
}
export const openSolid = (gfx: GfxController, model: SolidElementModel) =>
  openEditor(gfx, model);

class SolidElementView extends GfxElementModelView<SolidElementModel> {
  static override type = 'solid';

  override onCreated() {
    super.onCreated();
    // A locked card opens for no editing, as BlockSuite's own elements do.
    this.on('dblclick', () => {
      if (!this.model.isLocked()) openEditor(this.gfx, this.model);
    });
  }
}

/** A new card's size, the mock's, and the least a resize leaves. */
export const SOLID_CARD = { h: 250, w: 300 };
export const SOLID_CARD_MIN = 60;

/** A solid scales with its card: resizing changes the picture, not its sizes. */
const solidInteraction = GfxViewInteractionExtension<SolidElementView>(
  'solid',
  {
    resizeConstraint: {
      maxHeight: 4000,
      maxWidth: 4000,
      minHeight: SOLID_CARD_MIN,
      minWidth: SOLID_CARD_MIN,
    },
  }
);

export const solidExtensions = [
  ElementRendererExtension('solid', solidRenderer),
  SolidElementView,
  solidInteraction,
];

export function addSolid(gfx: GfxController, box: Bound, kind: SolidKind) {
  return gfx.surface?.addElement({
    form: newForm(kind),
    hiddenEdges: 'dashed',
    marks: keyedElements<SolidMark>([]),
    pitch: DEFAULT_TURN.pitch,
    type: 'solid',
    xywh: box.serialize(),
    yaw: DEFAULT_TURN.yaw,
  });
}
