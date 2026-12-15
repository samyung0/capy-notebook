import type { UndoTarget } from '@/features/collaboration/undo';
import type { FigureBinding } from '@/features/questions/figureBinding';
import type { GraphElement, PlanePrint, Vec } from './model';
import type { ShapeHold } from './tools';
import { bboxOf, type View } from './view';

type PlaneOptions = PlanePrint & {
  polar?: boolean;
  hideGrid?: boolean;
  hideXAxis?: boolean;
  hideYAxis?: boolean;
  hideNumbers?: boolean;
};

export type PlaneView = PlaneOptions & {
  x0: number;
  y0: number;
  ppu: number;
  ppuY?: number;
};

export const planeY = (plane: PlaneView) =>
  plane.polar ? plane.ppu : (plane.ppuY ?? plane.ppu);

export const viewOfPlane = (plane: PlaneView, scale = 1): View => ({
  left: plane.x0,
  ppuX: plane.ppu * scale,
  ppuY: planeY(plane) * scale,
  top: plane.y0,
});

/** The card, editor and SVG preview share the same paper and axes. */
export const planePaper = (plane: PlaneOptions) => {
  const polar = Boolean(plane.polar);
  return {
    axis: true,
    axisArrows: !polar && Boolean(plane.axisArrows),
    borderless: Boolean(plane.borderless),
    darkHatch: Boolean(plane.darkHatch),
    denseHatch: Boolean(plane.denseHatch),
    grid: polar || !plane.hideGrid,
    hideNumbers: !polar && Boolean(plane.hideNumbers),
    hideXAxis: !polar && Boolean(plane.hideXAxis),
    hideYAxis: !polar && Boolean(plane.hideYAxis),
    outsideTicks: !polar && Boolean(plane.outsideTicks),
    polar,
    thickHatch: Boolean(plane.thickHatch),
    xTicks: !polar && Boolean(plane.xTicks),
    yTicks: !polar && Boolean(plane.yTicks),
  };
};

export const planeBoard = (
  plane: PlaneOptions,
  view: View,
  width: number,
  height: number
) => ({
  ...planePaper(plane),
  bbox: bboxOf(view, width, height),
});

export type PlaneCamera = { centre: Vec; ppu: number; ppuY?: number };

/** A canvas shape's figure edited as a plane (Epo 2026-12-06, N1, F1). */
export type ShapeEditing = {
  /** The outline as the hidden element points catch on (`hold.outline`). */
  catching: GraphElement[];
  /** Its own points and tools. */
  hold: ShapeHold;
  /** The outline, drawn under the marks as elements no tool reaches. */
  outline: GraphElement[];
  /** The frame's middle moved by `by` frame units (a dragged corner refits
   * the shape's box): the editor's camera follows, so nothing moves on
   * screen. The editor sets it. */
  shifted?: (by: Vec) => void;
  /** The outline and added shapes (polygons, circles) draw in the shape's
   * line colour, `width` screen pixels wide: the shape's line at 100%. */
  stroke: { ink: string; width: number };
};

/**
 * A canvas plane card opened in the graph editor (Epo 2026-11-17: one editor
 * for the canvas, notes and quizzes). The board hands the page this; the page
 * renders `GraphEditor` into `root`, over the board, where the plane's editor
 * always opened.
 */
export type PlaneEditing = {
  /** The card's elements and paper, written a step at a time. */
  binding: FigureBinding;
  /** The camera the card shows: the plane point at its middle and its scale,
   * the menu's 100%. */
  camera: PlaneCamera;
  /** Ends editing: the camera as left is written, and the board takes its
   * history back. */
  close: (camera: PlaneCamera) => void;
  /** Undo and Redo while it is open: only the steps taken in it. */
  history: UndoTarget;
  /** The objects list: workspace canvases only (Epo 2026-11-13, L2). */
  list: boolean;
  /** A board the server may draw (serverDrawn.ts): its formulas hold only
   * the characters its picture draws (Epo 2026-12-11). */
  drawn: boolean;
  /** Measured angle sizes and lengths: not on a student's answer (Epo
   * 2026-12-05, L1). */
  measures: boolean;
  /** Over the board, filling it; Escape no one took closes the editor. */
  root: HTMLElement;
  /** A shape's marks rather than a plane card's elements. */
  shape?: ShapeEditing;
};

/** Shows `editing` on the page; returns what takes it away again when the
 * board closes it (leaving the page, saving the board). */
export type PlaneOpener = (editing: PlaneEditing) => () => void;
