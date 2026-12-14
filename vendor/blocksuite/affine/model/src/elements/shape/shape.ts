import type {
  Bound,
  IBound,
  IVec,
  PointLocation,
  SerializedXYWH,
  XYWH,
} from '@blocksuite/global/gfx';
import type { BaseElementProps, PointTestOptions } from '@blocksuite/std/gfx';
import {
  field,
  GfxLocalElementModel,
  GfxPrimitiveElementModel,
  local,
  observe,
  prop,
} from '@blocksuite/std/gfx';
import * as Y from 'yjs';

import {
  DEFAULT_ROUGHNESS,
  FontFamily,
  FontStyle,
  FontWeight,
  ShapeStyle,
  ShapeType,
  StrokeStyle,
  TextAlign,
  TextResizing,
  type TextStyleProps,
  TextVerticalAlign,
} from '../../consts/index.js';
import { type Color, DefaultTheme } from '../../themes/index.js';
import { shapeMethods } from './api/index.js';

export type ShapeProps = BaseElementProps & {
  shapeType: ShapeType;
  radius: number;
  filled: boolean;
  fillColor: Color;
  strokeWidth: number;
  strokeColor: Color;
  strokeStyle: StrokeStyle;
  shapeStyle: ShapeStyle;
  // https://github.com/rough-stuff/rough/wiki#roughness
  roughness?: number;

  text?: Y.Text;
  // Capy (local change 87)
  marks?: Y.Map<unknown>;
  // Capy (local change 88)
  corners?: [number, number][];
  from?: ShapeType;
  marksFrame?: [number, number, number, number];
  textHorizontalAlign?: TextAlign;
  textVerticalAlign?: TextVerticalAlign;
  textResizing?: TextResizing;
  maxWidth?: false | number;
} & Partial<TextStyleProps>;

/** Capy (local change 87): a change to the marks reaches no field, so the
 * shape says so itself, and the board draws them again. */
function observeMarks(
  event: Y.YEvent<Y.Map<unknown>> | null,
  shape: ShapeElementModel,
  transaction: Y.Transaction | null
) {
  shape.marksSeen++;
  // Local change 89: counted once per change, as Y.Map's size walks it.
  shape.marksCount = shape.marks?.size ?? 0;
  if (!(event && transaction)) return;
  shape.surface.elementUpdated.next({
    id: shape.id,
    local: transaction.local,
    oldValues: {},
    props: { marks: shape.marks },
  });
}

/** Capy (local change 89): what a shape's marks reach, which the board sets
 * through `shapeMarksPainter.extent` (`affine/gfx/shape`): their box in the
 * shape's unrotated frame relative to its top left, in board units (it may
 * start before 0 or end past the box), or null. It is read often (each frame
 * the shape is in view, each pointer move over it), so it should keep its
 * answer while nothing it reads changes; it must not read `elementBound`,
 * which reads it. `hit` says whether a point in that frame, in board units,
 * is on a mark at the view's `zoom`: only a press on a mark takes the shape
 * by its marks. */
export const shapeMarksReach: {
  // Capy (local change 99): preview linked points locally, store once on drop.
  resize?: (model: ShapeElementModel, bound: Bound, commit: boolean) => boolean;
  extent: ((model: ShapeElementModel) => XYWH | null) | null;
  hit: ((model: ShapeElementModel, point: IVec, zoom: number) => boolean) | null;
} = { extent: null, hit: null };

export const SHAPE_TEXT_PADDING = 20;
export const SHAPE_TEXT_VERTICAL_PADDING = 10;

export class ShapeElementModel extends GfxPrimitiveElementModel<ShapeProps> {
  /**
   * The bound of the text content.
   */
  textBound: IBound | null = null;

  get type() {
    return 'shape';
  }

  static propsToY(props: ShapeProps) {
    if (typeof props.text === 'string') {
      props.text = new Y.Text(props.text);
    }

    // Capy (local change 87): marks given plain become the stored map.
    if (props.marks && !(props.marks instanceof Y.Map)) {
      const marks = new Y.Map<unknown>();
      for (const [id, entry] of Object.entries(props.marks))
        marks.set(id, entry);
      props.marks = marks;
    }

    return props;
  }

  /** Capy (local change 87): how many times the marks changed, which the
   * board's drawing of them is kept by. */
  marksSeen = 0;

  /** Capy (local change 89): how many marks the shape holds, counted as they
   * change: bounds, hit tests and culling ask on every frame. */
  marksCount = 0;

  override containsBound(bounds: Bound) {
    return shapeMethods[this.shapeType].containsBound(bounds, this);
  }

  override getLineIntersections(start: IVec, end: IVec) {
    return shapeMethods[this.shapeType].getLineIntersections(start, end, this);
  }

  override getNearestPoint(point: IVec): IVec {
    return shapeMethods[this.shapeType].getNearestPoint(point, this) as IVec;
  }

  override getRelativePointLocation(point: IVec): PointLocation {
    return shapeMethods[this.shapeType].getRelativePointLocation(point, this);
  }

  /** Capy (local change 89): the box the marks reach past the shape's own. */
  override get drawnXYWH(): XYWH | null {
    if (!this.marksCount) return null;
    return shapeMarksReach.extent?.(this) ?? null;
  }

  override includesPoint(x: number, y: number, options: PointTestOptions) {
    return (
      shapeMethods[this.shapeType].includesPoint.call(this, x, y, {
        ...options,
        ignoreTransparent: options.ignoreTransparent ?? true,
      }) || this._onMarks(x, y, options.zoom ?? 1)
    );
  }

  /** Capy (local change 89): a press on one of the marks takes the shape, as
   * its figure is one element; the board says where they are drawn
   * (`shapeMarksReach.hit`), and empty paper between them takes nothing. */
  private _onMarks(x: number, y: number, zoom: number) {
    if (!(this.marksCount && shapeMarksReach.hit)) return false;
    const [bx, by, w, h] = this.deserializedXYWH;
    // The point in the shape's unrotated frame, from its top left.
    const rad = (-(this.rotate ?? 0) * Math.PI) / 180;
    const mx = x - bx - w / 2;
    const my = y - by - h / 2;
    const lx = mx * Math.cos(rad) - my * Math.sin(rad) + w / 2;
    const ly = mx * Math.sin(rad) + my * Math.cos(rad) + h / 2;
    return shapeMarksReach.hit(this, [lx, ly], zoom);
  }

  @field(DefaultTheme.shapeTextColor)
  accessor color!: Color;

  /** Capy (local change 88): a `polygon`'s corners as fractions of its box, in
   * the board's mark order (from the bottom-left-most corner, anticlockwise as
   * the page shows it), so a corner keeps its index as it is dragged. Other
   * shape types leave it unset and ignore it. */
  @field()
  accessor corners: [number, number][] | undefined = undefined;

  /** Capy (local change 88): the board polygon a `polygon` was made from by
   * a dragged corner, whose marks it keeps drawing on its own corners, by
   * index (the app's `markTypeOf`). A polygon made as one, and every other
   * type, leaves it unset or ignores it. */
  @field()
  accessor from: ShapeType | undefined = undefined;

  /** Capy (local change 88): the box a dragged `polygon`'s marks are shared
   * on, as `[middle x, middle y, width, height]` shares of its own box (from
   * its middle, y up, unturned): the box they were made on, so a dragged
   * corner rewrites no mark. Unset, the box itself; other types ignore it. */
  @field()
  accessor marksFrame: [number, number, number, number] | undefined =
    undefined;

  @field()
  accessor fillColor: Color = DefaultTheme.shapeFillColor;

  @field()
  accessor filled: boolean = false;

  @field(FontFamily.Inter as string)
  accessor fontFamily!: string;

  // Capy (local change 45): 16, as the board's other text starts.
  @field(16)
  accessor fontSize!: number;

  @field(FontStyle.Normal as FontStyle)
  accessor fontStyle!: FontStyle;

  @field(FontWeight.Regular as FontWeight)
  accessor fontWeight!: FontWeight;

  /** Capy (local change 87): the board's marks on a circle or a flat polygon
   * (Epo 2026-12-06, N1), one entry per mark id. The map comes with the shape,
   * as a group's children do, so two people's first marks go into one map;
   * a shape another writer made may lack it. */
  @observe(observeMarks)
  @field()
  accessor marks: Y.Map<unknown> | undefined = new Y.Map<unknown>();

  @field(false as false | number)
  accessor maxWidth: false | number = false;

  @field([SHAPE_TEXT_VERTICAL_PADDING, SHAPE_TEXT_PADDING])
  accessor padding: [number, number] = [
    SHAPE_TEXT_VERTICAL_PADDING,
    SHAPE_TEXT_PADDING,
  ];

  @field()
  accessor radius: number = 0;

  @field(0)
  accessor rotate: number = 0;

  @field(DEFAULT_ROUGHNESS)
  accessor roughness: number = DEFAULT_ROUGHNESS;

  @field()
  accessor shadow: {
    /**
     * @deprecated Since the shadow blur will reduce the performance of canvas rendering,
     * we already disable the shadow blur rendering by default, so set this field will not take effect.
     * You can enable it by setting the flag `enable_shape_shadow_blur` in the awareness store.
     * https://web.dev/articles/canvas-performance#avoid_shadowblur
     */
    blur: number;
    offsetX: number;
    offsetY: number;
    color: Color;
  } | null = null;

  @field()
  accessor shapeStyle: ShapeStyle = ShapeStyle.General;

  @field()
  accessor shapeType: ShapeType = ShapeType.Rect;

  @field()
  accessor strokeColor: Color = DefaultTheme.shapeStrokeColor;

  @field()
  accessor strokeStyle: StrokeStyle = StrokeStyle.Solid;

  @field()
  accessor strokeWidth: number = 4;

  @field()
  accessor text: Y.Text | undefined = undefined;

  @field(TextAlign.Center as TextAlign)
  accessor textAlign!: TextAlign;

  @local()
  accessor textDisplay: boolean = true;

  @field(TextAlign.Center as TextAlign)
  accessor textHorizontalAlign!: TextAlign;

  @field(TextResizing.AUTO_HEIGHT as TextResizing)
  accessor textResizing: TextResizing = TextResizing.AUTO_HEIGHT;

  @field(TextVerticalAlign.Center as TextVerticalAlign)
  accessor textVerticalAlign!: TextVerticalAlign;

  @field()
  accessor xywh: SerializedXYWH = '[0,0,100,100]';
}

export class LocalShapeElementModel extends GfxLocalElementModel {
  roughness: number = DEFAULT_ROUGHNESS;

  textBound: Bound | null = null;

  textDisplay: boolean = true;

  get type() {
    return 'shape';
  }

  @prop()
  accessor color: Color = DefaultTheme.shapeTextColor;

  @prop()
  accessor fillColor: Color = DefaultTheme.shapeFillColor;

  @prop()
  accessor filled: boolean = false;

  @prop()
  accessor fontFamily: string = FontFamily.Inter;

  @prop()
  accessor fontSize: number = 16;

  @prop()
  accessor fontStyle: FontStyle = FontStyle.Normal;

  @prop()
  accessor fontWeight: FontWeight = FontWeight.Regular;

  @prop()
  accessor padding: [number, number] = [
    SHAPE_TEXT_VERTICAL_PADDING,
    SHAPE_TEXT_PADDING,
  ];

  @prop()
  accessor radius: number = 0;

  @prop()
  accessor shadow: {
    blur: number;
    offsetX: number;
    offsetY: number;
    color: Color;
  } | null = null;

  @prop()
  accessor shapeStyle: ShapeStyle = ShapeStyle.General;

  @prop()
  accessor shapeType: ShapeType = ShapeType.Rect;

  @prop()
  accessor strokeColor: Color = DefaultTheme.shapeStrokeColor;

  @prop()
  accessor strokeStyle: StrokeStyle = StrokeStyle.Solid;

  @prop()
  accessor strokeWidth: number = 4;

  @prop()
  accessor text: string = '';

  @prop()
  accessor textAlign: TextAlign = TextAlign.Center;

  @prop()
  accessor textVerticalAlign: TextVerticalAlign = TextVerticalAlign.Center;
}
