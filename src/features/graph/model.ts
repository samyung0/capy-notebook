import * as limits from '@/api/limits.generated';
import type { AngleStyle } from './angleStyle';
/* The one graph model every surface holds and draws (the graph convergence
 * plan, Epo 2026-11-16, D1/D16): quiz and note graphs, the bank and the
 * canvas plane. Constructions name their points by id; free marks hold their
 * own coordinates. The validators (questions/validation.ts `graphElementSchema`,
 * Go `questions.graph`, Rust `questions::graph_element`) admit every kind. */

export type Vec = [number, number];

export type Count = 1 | 2 | 3;
export type LineStyle = {
  dash?: boolean | 'dotted';
  /** Thin, normal or bold (half, one or one and a half times the line). */
  weight?: Count;
  hidden?: boolean;
};

export const LABEL_OFFSET_MAX = limits.QUESTION_GRAPH_LABEL_OFFSET_MAX;

type Fill<T = string> = {
  /** The other curve by id. A missing boundary leaves the fill out. */
  fillTo?: T;
  hatch?: boolean;
};

/** Built from the directed pair AB and either a point P or a ratio AX:XB. */
export type ConstructionRule =
  | {
      kind: 'parallel' | 'perpendicular' | 'foot' | 'bisector';
      of: [string, string];
      from: string;
    }
  | { kind: 'divide'; of: [string, string]; ratio: Vec };

/** What keeps a point where it was caught (Epo 2026-12-06, P3–P5); its
 * `coords` are written where the rule puts it, so a reader that knows no rule
 * still draws it there.
 * - `on`: on a segment, line or polygon (`t` the side's number plus the share
 *   of it; a segment's or line's from its first point), or a circle, arc or
 *   sector (`t` degrees round its centre).
 * - `cross`: where two of those cross, at the crossing nearest where it is.
 * - `touch`: where a tangent from point `from` touches circle `of`; `pick`
 *   which of the two.
 * - `equal`: as far from point `from` as points `of` are apart, `turn`
 *   degrees round from it.
 * - `angle`: at vertex `at`, turned from point `from` by angle `of`'s size
 *   (clockwise or not), `far` from the vertex. */
export type PointRule =
  | ConstructionRule
  | { kind: 'on'; of: string; t: number }
  | { kind: 'cross'; of: [string, string] }
  | { kind: 'touch'; of: string; from: string; pick: number }
  | { kind: 'equal'; of: [string, string]; from: string; turn: number }
  | {
      kind: 'angle';
      of: string;
      at: string;
      from: string;
      far: number;
      clockwise?: boolean;
    };

/** The constructions: a formula row, points, and what is built on points
 * named by id. A segment may take arrowheads at one or both ends and a
 * label a text size in pixels, as the plane's vector and label do. A formula
 * row is its LaTeX as typed (Epo 2026-11-18): `y=2x`, `x^2+y^2=4`, a
 * restriction `\left\lbrace a\le x\le b\right\rbrace` inside it; what
 * it draws is read from it (`readExpression`). */
type Construction =
  | ({
      type: 'expression';
      id: string;
      latex: string;
      /** Fill a function of x over this interval, to another or the x axis. */
      fillRange?: Vec;
    } & LineStyle &
      Fill)
  | {
      type: 'point';
      id: string;
      name?: string;
      labelOffset?: Vec;
      coords: Vec;
      /** Its name without the dot, as exam figures print vertices. */
      dotless?: boolean;
      hidden?: boolean;
      rule?: PointRule;
    }
  | ({ type: 'line'; id: string; points: [string, string] } & LineStyle)
  | ({
      type: 'segment';
      id: string;
      points: [string, string];
      /** 1 to 3 hatch marks; segments with the same count are equal in length. */
      ticks?: number;
      parallel?: Count;
      arrow?: boolean | 'both';
      /** Join its midpoint to the displaced label. */
      leader?: boolean;
      /** Typed text by its middle, or with `measure` its length. */
      label?: string;
      labelOffset?: Vec;
      measure?: boolean;
    } & LineStyle)
  | ({ type: 'circle'; id: string; center: string; radius: number } & LineStyle)
  | {
      type: 'text';
      id: string;
      coords: Vec;
      text: string;
      size?: number;
      hidden?: boolean;
    }
  | (AngleStyle & {
      /** The non-reflex angle at the middle point, or with `reflex` the one
       * round the other way; a right angle draws the square mark. Its label is
       * typed text, or with `measure` its size in degrees; 2 or 3 `arcs` mark
       * equal angles, as ticks mark equal sides. */
      type: 'angle';
      id: string;
      points: [string, string, string];
      label?: string;
      labelOffset?: Vec;
      measure?: boolean;
      arcs?: number;
      reflex?: boolean;
      hidden?: boolean;
    })
  | ({
      /** Counterclockwise from the first point to the second around `center`,
       * or with `clockwise` the other way round (the bar's Swap ends, Epo
       * 2026-12-05), at the first point's distance. */
      type: 'arc';
      id: string;
      center: string;
      points: [string, string];
      clockwise?: boolean;
    } & LineStyle &
      Fill<string | string[]>)
  | ({
      type: 'sector';
      id: string;
      center: string;
      points: [string, string];
      clockwise?: boolean;
      shade?: boolean;
      hatch?: boolean;
    } & LineStyle)
  | ({
      type: 'polygon';
      id: string;
      points: string[];
      shade?: boolean;
      hatch?: boolean;
    } & LineStyle);

/** The free marks: a stroke (a two-point one with `arrow` is a vector), a
 * curve with optional [in, out] Bézier handles per point, an upright ellipse
 * and a LaTeX formula centred on its point at `size` pixels. */
export type FreeMark =
  | ({
      type: 'polyline';
      id: string;
      coords: Vec[];
      arrow?: boolean;
    } & LineStyle)
  | ({
      type: 'curve';
      id: string;
      coords: Vec[];
      handles?: [Vec, Vec][];
    } & LineStyle)
  | ({ type: 'ellipse'; id: string; center: Vec; radii: Vec } & LineStyle)
  | {
      type: 'formula';
      id: string;
      coords: Vec;
      latex: string;
      size?: number;
      hidden?: boolean;
    };

export type GraphElement = Construction | FreeMark;

/** The kinds the question graph editor writes as rows. */
export type RowElement = Construction;

const FREE_MARKS = new Set<GraphElement['type']>([
  'curve',
  'ellipse',
  'formula',
  'polyline',
]);
export const isFreeMark = (element: GraphElement): element is FreeMark =>
  FREE_MARKS.has(element.type);

export type HatchStyle = {
  darkHatch?: boolean;
  denseHatch?: boolean;
  thickHatch?: boolean;
};

export type PlanePrint = HatchStyle & {
  borderless?: boolean;
  axisArrows?: boolean;
  xTicks?: boolean;
  yTicks?: boolean;
  outsideTicks?: boolean;
};

/** Axes and grid shown or not; a polar board draws rings and spokes. */
export type Board = PlanePrint & {
  bbox: [number, number, number, number];
  axis: boolean;
  grid: boolean;
  polar?: boolean;
  /** Individual axes and their labels on a Cartesian canvas plane. */
  hideXAxis?: boolean;
  hideYAxis?: boolean;
  hideNumbers?: boolean;
};

export type Graph = { board: Board; elements: GraphElement[] };

/** A graph at its pixel size, as a quiz or note graph is stored. */
export type SizedGraph = Graph & { width: number; height: number };

/** Where a graph is drawn on its canvas, in canvas pixels. */
export type Frame = { h: number; w: number; x: number; y: number };

/** Text sizes in pixels: a label's and a formula's, until a size is set (Epo
 * 2026-11-13). Text keeps its size as a graph zooms. */
export const LABEL_SIZE = 15;
export const FORMULA_SIZE = 18;
