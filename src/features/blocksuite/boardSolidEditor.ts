import { DefaultTool } from '@blocksuite/affine/blocks/surface';
import { ThemeProvider } from '@blocksuite/affine/shared/services';
import type { GfxController } from '@blocksuite/affine/std/gfx';
import { RefreshIcon } from '@hugeicons/core-free-icons';
import { html, nothing, render } from 'lit';
import { live } from 'lit/directives/live.js';
import { unsafeSVG } from 'lit/directives/unsafe-svg.js';
import { BOARD_CATALOG } from '@/api/board.generated';
import { userToast } from '@/components/ui/userToast';
import { degreesText } from '@/features/graph/measure';
import {
  CORNER_CURSOR,
  draggedSize,
  drawChip,
  drawNameChip,
  drawTagChip,
  drawTextFrame,
  frameCornerAt,
} from '@/features/graph/overlay';
import {
  type Caught,
  catchAt,
  faceAt,
  faceRef,
  frontFace,
  insidePolygon,
  lineAt,
  NEAR,
  offLine,
  samePoint,
  type Tag,
} from '@/features/solid/catch';
import {
  areaOf,
  canSection,
  cutSources,
  edgesOf,
  fromPreset,
  hinges,
} from '@/features/solid/construction';
import { rejoinFlatFaces } from '@/features/solid/deform';
import {
  type Box,
  cardProjection,
  DEFAULT_TURN,
  degreesAt,
  type Figure,
  type FigureMark,
  facesBend,
  figureOf,
  HIDDEN_EDGES,
  type HiddenEdges,
  lineOnFace,
  PITCH_MAX,
  type Projection,
  project,
  segmentLength,
  segmentMarks,
  settledTurn,
  sideOutlines,
  TURN_PER_PIXEL,
  type Turn,
  undefinedMarks,
  type Vec,
  VIEWS,
} from '@/features/solid/figure';
import {
  type CornerRef,
  clearedMarks,
  type Dimension,
  type FaceRef,
  freeName,
  isRoundKind,
  isSolidForm,
  type LengthAt,
  NEW_PARTS,
  NEW_TOPS,
  newPartId,
  type PlacedMark,
  type PointRef,
  partSizes,
  placedMarks,
  restack,
  SEGMENT_STYLES,
  type SegmentPen,
  SIZE_STEP,
  type SizeKey,
  SOLID_KINDS,
  SOLID_MARKS_KEPT_MAX,
  SOLID_MARKS_MAX,
  SOLID_SIZE_MAX,
  SOLID_SIZE_MIN,
  SOLID_TEXT_MAX,
  type SolidBase,
  type SolidForm,
  type SolidKind,
  type SolidMark,
  type SolidPart,
  type SolidTop,
  sizeOf,
  storedMark,
  TOPS,
  type TopKind,
  topFaceOf,
  topsFor,
} from '@/features/solid/form';
import {
  edgeKey,
  flatOf,
  LETTERS,
  length3,
  mul,
  pointOf,
  solidOf,
  sub,
  withSegments,
} from '@/features/solid/mesh';
import {
  axes,
  dragDelta,
  type FreeMove,
  firstVertex,
  fixedCorner,
  type Selection,
  selectedIndices,
  selectedPosition,
  toggleVertex,
  translated,
} from '@/features/solid/moveSurface';
import {
  dashOf,
  labelFont as fontFor,
  labelSize,
  nameFont,
  paintFigure,
  solidCardScale,
  widthOf,
} from '@/features/solid/paint';
import { type Snap, snapVertex } from '@/features/solid/snapSurface';
import { SolidView, sheetPlane } from '@/features/solid/solidView';
import { carryDiscarded, type Surface } from '@/features/solid/surface';
import { m } from '@/i18n';
import { PAPER } from './boardData';
import { holdBoardViewer, openBoardEditor, toolTip } from './boardEditorShell';
import { isId } from './boardRules';
import {
  HIDDEN_EDGE_NAMES,
  paintSolidCard,
  SOLID_KIND_NAMES,
  SolidElementModel,
  setSolidEditor,
  solidInk,
} from './boardSolid';
import { hugeIcon, mathsIcon } from './boardTools';
import {
  beginFold,
  beginRaise,
  constructionPanel,
  type Draft,
  draftClick,
  draftPreview,
  draftSectionLabel,
  drawDraft,
  grabRaise,
  letters,
  modelPoint,
  type Operation,
  onOriginal,
} from './solidConstruction';
import { EdgeDivision } from './solidDivision';
import { fieldListOpen, numberField, selectField } from './solidFields';
import { drawGrid } from './solidGrid';
import { drawHandles, handleAt, rounded } from './solidHandles';
import {
  type Labelled,
  labelEditor,
  type Placement,
  placementRows,
  repositionLabel,
  textAnchor,
} from './solidLabels';
import {
  advanceNet,
  beginNet,
  netHold,
  netKeepsMarks,
  netTurn,
} from './solidNet';
import { PlaneGuide } from './solidPlanes';
import { RoundCut } from './solidRoundCut';

type Tool = 'select' | 'point' | 'segment' | 'angle' | 'label' | 'erase';

/** How far a press goes before it turns the solid rather than clicks. */
const PIXELS_TO_DRAG = 4;
/** Room the editor leaves round the solid for names and lengths. */
const PAD = 44;
const BLUE = '#1e96eb';
/** A face lit for an angle, as the plane lights a polygon. */
const LIT_FACE = 'rgba(30, 150, 235, 0.12)';

const BOX_SIZES = {
  d: m.drawing_board_solid_depth,
  h: m.drawing_board_solid_height,
  w: m.drawing_board_solid_width,
};

const SIZE_NAMES: Record<SolidKind, Partial<Record<SizeKey, () => string>>> = {
  cone: { h: m.drawing_board_solid_height, r: m.drawing_board_solid_radius },
  cube: { a: m.drawing_board_solid_side },
  cuboid: BOX_SIZES,
  cylinder: {
    h: m.drawing_board_solid_height,
    r: m.drawing_board_solid_radius,
  },
  frustum: {
    h: m.drawing_board_solid_height,
    r: m.drawing_board_solid_bottom_radius,
    t: m.drawing_board_solid_top_radius,
  },
  hemisphere: { r: m.drawing_board_solid_radius },
  prism: {
    h: m.drawing_board_solid_height,
    l: m.drawing_board_solid_length,
    w: m.drawing_board_solid_base,
  },
  pyramid: { h: m.drawing_board_solid_height, w: m.drawing_board_solid_base },
  rectangularPyramid: BOX_SIZES,
  sphere: { r: m.drawing_board_solid_radius },
  surface: {},
  triangularPyramid: BOX_SIZES,
};

/** With their keys, shown in their tooltips: the mock's bar (S1). */
const TOOLS: { icon: string; id: Tool; key: string; label: () => string }[] = [
  {
    icon: 'select',
    id: 'select',
    key: 'V',
    label: m.drawing_board_solid_select,
  },
  { icon: 'point', id: 'point', key: 'P', label: m.drawing_board_solid_point },
  {
    icon: 'segment',
    id: 'segment',
    key: 'S',
    label: m.drawing_board_solid_segment,
  },
  { icon: 'angle', id: 'angle', key: 'N', label: m.drawing_board_solid_angle },
  { icon: 'label', id: 'label', key: 'T', label: m.drawing_board_solid_label },
  { icon: 'erase', id: 'erase', key: 'E', label: m.drawing_board_solid_erase },
];

/** The views a button sets: Reset's is the editor's own, Look around's the
 * stored turn. */
const VIEW_BUTTONS = [
  { label: m.drawing_board_solid_front, turn: VIEWS.front },
  { label: m.drawing_board_solid_side_view, turn: VIEWS.side },
  { label: m.drawing_board_solid_top, turn: VIEWS.top },
];

const nearPolyline = (at: Vec, line: Vec[]) => {
  for (let i = 1; i < line.length; i++)
    if (offLine(at, [line[i - 1], line[i]]).off <= NEAR) return true;
  return false;
};

/** `list` with `mark` in place of the one with its id, or added at the end;
 * null past the cap of marks in view on `form`, or of marks the card keeps,
 * which is said as a full plane says it. */
const withMark = (list: SolidMark[], mark: SolidMark, form: SolidForm) => {
  if (list.some(({ id }) => id === mark.id))
    return list.map((one) => (one.id === mark.id ? mark : one));
  const full =
    placedMarks(form, list).length >= SOLID_MARKS_MAX
      ? m.drawing_board_solid_marks_max({ max: SOLID_MARKS_MAX })
      : list.length >= SOLID_MARKS_KEPT_MAX
        ? m.drawing_board_solid_marks_kept_max({ max: SOLID_MARKS_KEPT_MAX })
        : null;
  if (!full) return [...list, mark];
  userToast({ title: full, variant: 'error' });
  return null;
};
/** `list` without the mark, and a segment's length labels with it. */
const withoutMark = (list: SolidMark[], id: string) =>
  list.filter(
    (one) =>
      one.id !== id &&
      !(one.type === 'length' && 'segment' in one.at && one.at.segment === id)
  );

/** A measured length as a figure label shows it. */
const shownLength = (value: number) => String(Number(value.toFixed(2)));

/** What a tag names, as board 11's tags say it. */
function tagText(tag: Tag) {
  switch (tag.type) {
    case 'midpoint':
      return m.drawing_board_catch_midpoint({ name: tag.of });
    case 'on':
      return m.drawing_board_catch_on({ name: tag.of });
    case 'centre':
      return tag.of
        ? m.drawing_board_solid_catch_centre_of({ name: tag.of })
        : m.drawing_board_solid_catch_centre();
    case 'perpendicular':
      return tag.of
        ? m.drawing_board_catch_perpendicular({ name: tag.of })
        : m.drawing_board_solid_catch_perpendicular();
    case 'rim':
      return m.drawing_board_catch_on_circle();
    case 'face':
      return m.drawing_board_solid_catch_on_face();
    case 'up':
      return m.drawing_board_solid_catch_up();
  }
}

/** Two length places alike. */
const sameLengthAt = (a: LengthAt, b: LengthAt) => {
  if ('segment' in a || 'segment' in b)
    return 'segment' in a && 'segment' in b && a.segment === b.segment;
  if ('side' in a || 'side' in b)
    return 'side' in a && 'side' in b && a.part === b.part && a.side === b.side;
  const [x, y] = [a.edge, b.edge];
  return (
    a.part === b.part &&
    ((x[0] === y[0] && x[1] === y[1]) || (x[0] === y[1] && x[1] === y[0]))
  );
};

/** Matches a canvas to its box on the screen; the size to draw at. */
function fitCanvas(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  root: HTMLElement
) {
  const { height, width } = root.getBoundingClientRect();
  const scale = window.devicePixelRatio || 1;
  if (
    canvas.width !== Math.round(width * scale) ||
    canvas.height !== Math.round(height * scale)
  ) {
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
  }
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return { height, width };
}

/** The room the solid takes on the screen: the editor less its top row, its
 * tools and, beside it or above it (whichever leaves more), its panel. */
function roomOf(
  root: HTMLElement,
  panel: Element | null,
  tools: Element | null
) {
  const box = root.getBoundingClientRect();
  const bottom = (tools?.getBoundingClientRect().top ?? box.bottom) - box.top;
  const full: Box = { h: bottom - 56, w: box.width, x: 0, y: 56 };
  if (!panel) return full;
  const sides = panel.getBoundingClientRect();
  const right = sides.right - box.left;
  const below = sides.bottom - box.top;
  const beside: Box = { ...full, w: full.w - right, x: right };
  const under: Box = { ...full, h: bottom - below, y: below };
  const side = (room: Box) => Math.min(room.w, room.h);
  return side(beside) >= side(under) ? beside : under;
}

type Grab = {
  move: (at: Vec) => void;
  end: (commit: boolean, tap?: boolean) => void;
};
type Custom = Surface & { id: string };
type Reshape = {
  // Cuts and attachments started from the main panel keep the preset intact until Apply.
  fromPanel?: boolean;
  free?: FreeMove & { original: number[][]; faces: number[][] };
  selection: Selection;
  coordinates: boolean;
  faceOn: boolean;
  snap: boolean;
  draft?: Draft;
  blocked: boolean;
  drag?: {
    before: Custom;
    preview?: Custom;
    guide?: Snap['guide'];
    hold?: { vertex: number; at: Vec; scale: number };
  };
};

/** A press that moves turns the solid, half a degree a pixel, as Desmos 3D and
 * GeoGebra's 3D view do; one that doesn't is a click. Turning writes nothing. */
function turnByDrag(
  canvas: HTMLCanvasElement,
  root: HTMLElement,
  hooks: {
    grab?: (at: Vec) => Grab | undefined;
    click?: (at: Vec) => void;
    hover?: (at: Vec | null) => void;
    turn: () => Turn;
    turned: (turn: Turn) => void;
    redraw: () => void;
    zoom: (factor: number, from: Vec, to: Vec) => void;
  }
) {
  const local = (event: MouseEvent): Vec => {
    const rect = root.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  };
  let press: {
    at: Vec;
    id: number;
    moved: boolean;
    turn: Turn;
    grab?: Grab;
  } | null = null;
  const touches = new Map<number, Vec>();
  const pinch = () => {
    const [a, b] = [...touches.values()];
    const centre: Vec = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    return {
      centre,
      distance: Math.max(1, Math.hypot(a[0] - b[0], a[1] - b[1])),
    };
  };
  canvas.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (press || touches.size) return;
      const at = local(event);
      const delta =
        event.deltaY *
        (event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? root.clientHeight
            : 1);
      hooks.zoom(Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.002)), at, at);
    },
    { passive: false }
  );
  canvas.addEventListener('pointerdown', (event) => {
    if (event.button > 1 || fieldListOpen()) return;
    const at = local(event);
    if (event.pointerType === 'touch') {
      if (touches.size >= 2) return;
      touches.set(event.pointerId, at);
      canvas.setPointerCapture(event.pointerId);
      if (touches.size === 2) {
        press?.grab?.end(false);
        press = null;
        root.toggleAttribute('data-turning', true);
        hooks.redraw();
        return;
      }
    }
    if (press) return;
    canvas.setPointerCapture(event.pointerId);
    let previous = at;
    const pan: Grab = {
      end: () => {},
      move: (to) => {
        hooks.zoom(1, previous, to);
        previous = to;
      },
    };

    press = {
      at,
      grab: event.button === 1 || event.shiftKey ? pan : hooks.grab?.(at),
      id: event.pointerId,
      moved: false,
      turn: hooks.turn(),
    };
  });
  canvas.addEventListener('pointermove', (event) => {
    const at = local(event);
    if (touches.size === 2 && touches.has(event.pointerId)) {
      const before = pinch();
      touches.set(event.pointerId, at);
      const next = pinch();
      hooks.zoom(next.distance / before.distance, before.centre, next.centre);
      return;
    }
    if (touches.has(event.pointerId)) touches.set(event.pointerId, at);
    if (press?.id !== event.pointerId) {
      if (event.pointerType !== 'touch') hooks.hover?.(at);
      return;
    }
    const [dx, dy] = [at[0] - press.at[0], at[1] - press.at[1]];
    if (!press.moved && Math.hypot(dx, dy) < PIXELS_TO_DRAG) return;
    press.moved = true;
    if (press.grab) {
      press.grab.move(at);
      return;
    }
    root.toggleAttribute('data-turning', true);
    hooks.turned(
      settledTurn({
        ...press.turn,
        pitch: press.turn.pitch + dy * TURN_PER_PIXEL,
        yaw: press.turn.yaw + dx * TURN_PER_PIXEL,
      })
    );
  });
  const end = (event: PointerEvent, click: boolean) => {
    touches.delete(event.pointerId);
    if (root.hasAttribute('data-turning') && touches.size < 2) {
      root.removeAttribute('data-turning');
      hooks.redraw();
    }
    if (press?.id !== event.pointerId) return;
    const { at, moved, grab } = press;
    press = null;
    if (grab) {
      if (click && moved) grab.move(local(event));
      grab.end(click && moved, click && !moved);
    } else if (click && !moved) hooks.click?.(at);
  };
  canvas.addEventListener('pointerup', (event) => end(event, true));
  canvas.addEventListener('pointercancel', (event) => end(event, false));
  canvas.addEventListener('lostpointercapture', (event) => end(event, false));
  canvas.addEventListener('pointerleave', () => hooks.hover?.(null));
}

// Moving text can swap sides every frame as the label solver avoids edges.
// Suppress only the transient editor labels. Restore them on pointer release.
const whileTurning = (
  root: HTMLElement,
  figure: Figure,
  playing = false
): Figure =>
  playing || root.hasAttribute('data-turning')
    ? {
        ...figure,
        marks: figure.marks.map((mark) => ({ ...mark, label: undefined })),
        names: [],
      }
    : figure;

/** The Reset, Front, Side and Top buttons. */
const viewButtons = (reset: () => Turn, set: (turn: Turn) => void) =>
  html`${[
    { label: m.drawing_board_solid_reset, turn: reset },
    ...VIEW_BUTTONS.map(({ label, turn }) => ({ label, turn: () => turn })),
  ].map(
    ({ label, turn }) =>
      html`<button
        class="capy-solid-view"
        type="button"
        @click=${() => set(turn())}
      >
        ${label()}
      </button>`
  )}`;

/** What an Angle has picked so far: points, a line, or a face. */
type Picked =
  | { refs: PointRef[]; type: 'points' }
  | { line: [PointRef, PointRef]; screen: [Vec, Vec]; type: 'line' }
  | { face: FaceRef; type: 'face' };

/**
 * A solid full screen (Epo 2026-12-05, R1; 2026-12-06, S1/C1): a drag on the
 * paper turns it, as Reset, Front, Side and Top do, none of it an undo step (as
 * a plane's view isn't); leaving writes the turn. The panel sets its parts (the
 * base kind and sizes, stacked parts and face attachments), typed turn and
 * hidden edges. Point places a point where it catches on the solid; Segment
 * joins two points; Angle marks three points, a line and a face, or two faces;
 * Label puts a length on an edge, a segment or a round side's outline; a click
 * on a name renames it; Erase takes an added mark away. While placing, the
 * pointer catches as board 11's does, with its tag and the angle reading. Each
 * change is one undo step, written at once onto the marks as they are then (a
 * peer's merged in).
 */
function openSolidEditor(gfx: GfxController, model: SolidElementModel) {
  let frame = 0;
  let tool: Tool = 'select';
  let pen: SegmentPen = {};
  let labelDimension: Dimension | undefined;
  let placement: Placement = 'auto';
  let movingText: string | undefined;
  let newAngle: string | undefined;
  let round: RoundCut | undefined;
  let planes: PlaneGuide | undefined;
  let division: EdgeDivision | undefined;
  const planeSnapshot = () => JSON.stringify([model.form, model.markList]);
  let turn = settledTurn(model);
  /** The view as it opened: leaving writes only what changed from it. */
  const opened = settledTurn(model);
  /** Whether it was turned here: only then does leaving write the turn. */
  let turned = false;
  let picked: Picked | null = null;
  const stackKey = () =>
    model.form.map(({ id, kind }) => `${id}:${kind}`).join(' ');
  let pickedOn = stackKey();
  /** The added mark Select picked, by id: Delete removes it. */
  let chosen: string | null = null;
  let selectedCorner: CornerRef | undefined;
  // `frame` is the one free text is laid on.
  let visibleLabels: { figure: Figure; frame: Box } | undefined;
  let draggingLabel: { preview?: SolidMark } | undefined;
  let sizing: { id: string; size: number; corner: number } | undefined;
  let framed:
    | { box: Box; at: Vec; size: number; id: string; automatic?: SolidMark }
    | undefined;
  let pointer: Vec | null = null;
  /** A name or label being typed, where it sits, and what writes it. A new
   * length label (`fresh`) writes its offered text even when left as it is. */
  let typing: {
    at: Vec;
    commit: (text: string) => void;
    font: string;
    fresh: boolean;
    text: string;
  } | null = null;
  const theme = gfx.std.get(ThemeProvider);
  /** The marks made on its parts as they are now, placed on them. */
  const shown = () => placedMarks(model.form, model.markList);
  const letGo = () => {
    sizing = undefined;
    draggingLabel = undefined;
    selectedCorner = undefined;
    movingText = undefined;
    newAngle = undefined;
    round = undefined;
    planes = undefined;
    division = undefined;
    picked = null;
    chosen = null;
    typing = null;
  };

  const surface = (): Custom | undefined => {
    const base = model.form[0];
    if (base.kind === 'surface') return base;
    const preset = reshape?.fromPanel && fromPreset(model.form);
    return preset ? { ...preset, id: base.id } : undefined;
  };
  let reshape: Reshape | undefined;
  const view = new SolidView();
  const shownTurn = () => {
    const op = reshape?.draft?.op;
    if (op?.mode === 'net') return netTurn(op);
    if (!reshape?.faceOn || reshape.draft) return turn;
    const part = surface();
    return part ? (sheetPlane(part)?.turn ?? turn) : turn;
  };
  const resetZoom = () => {
    view.reset();
    redraw();
  };
  const zoom = (factor: number, from?: Vec, to?: Vec) => {
    if (reshape?.drag || typing || draggingLabel || sizing) return;
    view.change(room(), factor, from, to);
    pointer = null;
    redraw();
  };
  const cancelDraft = () => {
    if (reshape?.fromPanel) reshape = undefined;
    else if (reshape) reshape.draft = undefined;
    drawControls();
    redraw();
  };
  const exitShape = () => {
    reshape = undefined;
    drawControls();
    redraw();
  };
  let closeSurface: (() => void) | undefined;
  let preview: HTMLDialogElement | undefined;
  const shell = openBoardEditor(gfx, model.id, {
    // The marks in view and those of removed parts: those of a part's other
    // kinds stay for a change back.
    clear: {
      empty: () =>
        clearedMarks(model.form, model.markList).length ===
        model.markList.length,
      run: () => {
        letGo();
        writeMarks(clearedMarks(model.form, model.markList));
        drawControls();
      },
    },
    fit: resetZoom,
    onDelete: () => {
      if (!chosen) return false;
      writeMarks(withoutMark(model.markList, chosen));
      chosen = null;
      drawControls();
      return true;
    },
    onEscape: () => {
      if (draggingLabel || sizing) {
        draggingLabel = undefined;
        sizing = undefined;
        redraw();
        return true;
      }
      const editing = controls.querySelector<HTMLInputElement>(
        '.capy-solid-label-field input:focus'
      );
      if (editing) {
        const mark = model.markList.find((item) => item.id === chosen);
        if (mark && 'text' in mark) editing.value = mark.text ?? '';
        editing.blur();
        return true;
      }
      if (movingText || division || (planes && !planes.direct) || round) {
        pick('select');
        return true;
      }
      if (reshape) {
        if (reshape.draft?.drag) reshape.draft.drag.end(false);
        else if (reshape.drag) {
          reshape.drag = undefined;
          reshape.blocked = false;
          drawControls();
          redraw();
        } else if (reshape.draft) cancelDraft();
        else exitShape();
        return true;
      }
      if (typing) {
        typing = null;
        drawControls();
      } else if (picked) picked = null;
      else if (chosen) {
        chosen = null;
        drawControls();
      } else if (planes) pick('select');
      else return false;
      redraw();
      return true;
    },
    onLeave: () => {
      preview?.close();
      closeSurface?.();
      cancelAnimationFrame(frame);
      resizes.disconnect();
      removed?.unsubscribe();
      // Where it was left, outside the undo history, as a plane's view: only
      // the settings changed here, so a peer's change to the others stays.
      const view = (t: Turn) => ({
        depthAngle: t.depthAngle ?? 45,
        depthScale: t.depthScale ?? 0,
        pitch: t.pitch,
        yaw: t.yaw,
      });
      const [was, now] = [view(opened), view(turn)];
      const changed = (Object.keys(now) as (keyof typeof now)[]).filter(
        (key) => now[key] !== was[key]
      );
      if (turned && gfx.getElementById(model.id) && changed.length)
        gfx.doc.withoutTransact(() => {
          for (const key of changed) model[key] = now[key];
        });
    },
    onShortcut: (key) => {
      if (reshape?.drag || reshape?.draft) return false;
      const found = TOOLS.find((each) => each.key === key);
      if (found) pick(found.id);
      return !!found;
    },
    onUpdate: () => {
      if (preview?.open) drawPreview?.();
      if (planes && planes.snapshot !== planeSnapshot()) {
        planes = undefined;
        picked = null;
      }
      if (round && round.snapshot !== planeSnapshot()) round = undefined;
      if (division && division.snapshot !== planeSnapshot())
        division = undefined;
      // Undo or a peer changed the parts: what was half picked, chosen or being
      // typed belongs to another solid.
      if (reshape) {
        const part = surface();
        const stale =
          reshape.draft &&
          JSON.stringify(part) !== JSON.stringify(reshape.draft.source);
        // A peer can replace the faces via Edit as text without changing
        // the part id. Never rejoin a crease supplied by another editor.
        if (
          !part ||
          stackKey() !== pickedOn ||
          (reshape.fromPanel && stale) ||
          (reshape.free &&
            JSON.stringify(part.faces) !== JSON.stringify(reshape.free.faces))
        )
          reshape = undefined;
        else {
          const { selection, drag } = reshape;
          if (stale) reshape.draft = undefined;
          if (
            (selection.kind === 'vertex' &&
              selection.others?.some((i) => i >= part.vertices.length)) ||
            selection.index >=
              (selection.kind === 'vertex'
                ? part.vertices.length
                : selection.kind === 'edge'
                  ? edgesOf(part).length
                  : part.faces.length)
          )
            reshape.selection = firstVertex;
          if (drag && JSON.stringify(part) !== JSON.stringify(drag.before))
            reshape.drag = undefined;
          reshape.blocked = false;
        }
      }
      if (stackKey() !== pickedOn) {
        pickedOn = stackKey();
        letGo();
      }
      drawControls();
      redraw();
    },
    zoom: {
      in: () => zoom(1.25),
      out: () => zoom(0.8),
      percent: { reset: resetZoom, value: () => view.scale },
    },
  });
  if (!shell) return;
  const { canvas, controls, ctx, root } = shell;
  root.classList.add('capy-solid-editor');
  // A peer removing the card closes it.
  const removed = gfx.surface?.elementRemoved.subscribe(({ id }) => {
    if (id === model.id) shell.close();
  });

  const writeMarks = (next: SolidMark[] | null, join = false) => {
    if (next) shell.write(() => model.writeMarks(next), join);
  };
  /** A placed mark stored on its parts and added. */
  const addMark = (mark: PlacedMark | SolidMark, join = false) => {
    const stored = 'on' in mark ? mark : storedMark(model.form, mark);
    const next = withMark(model.markList, stored, model.form);
    writeMarks(next, join);
    return next;
  };
  const room = () =>
    roomOf(
      root,
      controls.querySelector('.capy-solid-panel'),
      controls.querySelector('.capy-plane-tools')
    );
  const projection = (): Projection => {
    const available = room();
    const frame = view.frame(
      available,
      reshape ? Math.min(68, Math.max(32, root.clientWidth / 7)) : PAD
    );
    const op = reshape?.draft?.op;
    const kept = round?.kept;
    const form: SolidForm = kept
      ? [kept]
      : reshape?.draft && !onOriginal(reshape.draft.op)
        ? [{ ...draftPreview(reshape.draft), id: model.form[0].id }]
        : reshape?.drag?.preview
          ? [reshape.drag.preview]
          : model.form;
    const projected = project(
      form,
      shownTurn(),
      frame,
      'ball',
      0,
      op?.mode === 'net'
        ? netHold(op, frame)
        : (reshape?.draft?.drag?.hold ?? reshape?.drag?.hold)
    );
    // Points on added segments resolve here, so every reader of this
    // projection finds them, whether or not a figure was drawn from it.
    projected.solid = withSegments(
      projected.solid,
      placedMarks(form, model.markList)
    );
    // Labels can use the margin around the drawing, including while zoomed.
    projected.frame = available;
    // Free text is stored on the card's frame: lay it on that frame as it
    // lies round this drawing, so it sits by the solid where the card puts it.
    if (
      tool === 'label' ||
      model.markList.some((mark) => mark.type === 'text' && 'x' in mark.at)
    ) {
      const [, , w, h] = model.deserializedXYWH;
      const size = solidCardScale(w, h);
      const card = cardProjection(
        form,
        shownTurn(),
        model.markList,
        w / size,
        h / size
      );
      const k = card.scale ? projected.scale / card.scale : 0;
      projected.textFrame = {
        h: (h / size) * k,
        w: (w / size) * k,
        x: projected.centre[0] - card.centre[0] * k,
        y: projected.centre[1] - card.centre[1] * k,
      };
    }
    return projected;
  };
  /** Name marks for the part a cut keeps: its kept corners as they showed on
   * `source`, and its new corners by the next letters `source` did not use, so
   * no letter changes its corner. */
  const cutNameMarks = (source: Surface, next: SolidForm): SolidMark[] => {
    const half = next[0];
    if (half.kind !== 'surface') return [];
    const renamed = new Map<number, string>();
    for (const mark of shown())
      if (mark.type === 'name' && mark.at.part === 0)
        renamed.set(mark.at.corner, mark.text);
    const used = new Map<number, string>();
    for (const { letter, ref } of solidOf(model.form).corners)
      if (ref.part === 0)
        used.set(ref.corner, renamed.get(ref.corner) ?? letter);
    const taken = new Set(used.values());
    const free = [...LETTERS].filter((letter) => !taken.has(letter));
    return cutSources(source, half).flatMap((from, corner) => {
      const text = from < 0 ? free.shift() : used.get(from);
      return text && text !== LETTERS[corner]
        ? [
            storedMark(next, {
              at: { corner, part: 0 },
              id: '',
              text,
              type: 'name',
            }),
          ]
        : [];
    });
  };
  const figureNow = (p: Projection) =>
    figureOf(p, model.hiddenEdges, model.markList);
  // ------------------------------------------------------------ hit tests

  const labelBox = (at: Vec, text: string, font: string, size = 13) => {
    ctx.save();
    ctx.font = font;
    const w = ctx.measureText(text).width + 8;
    ctx.restore();
    const h = Math.max(22, size * 1.2 + 4);
    return { h, w, x: at[0] - w / 2, y: at[1] - h / 2 };
  };
  const inBox = ([x, y]: Vec, box: Box) =>
    x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h;
  const labelFont = ({ type, label }: FigureMark) => fontFor(type, label?.size);
  const markBox = (mark: FigureMark, label: NonNullable<FigureMark['label']>) =>
    labelBox(
      label.at,
      label.text,
      labelFont(mark),
      labelSize(mark.type, label.size)
    );
  const nameBox = (name: Figure['names'][number]) =>
    labelBox(name.at, name.text, nameFont(name.size), name.size ?? 14);
  /** The added mark under a pixel: its lines, arc, square, dot or label. */
  const shadeAt = (figure: Figure, at: Vec) => {
    for (let i = figure.marks.length - 1; i >= 0; i--) {
      const mark = figure.marks[i];
      if (mark.shade && insidePolygon(at, mark.shade)) return mark;
    }
    return null;
  };
  const captionAt = (figure: Figure, at: Vec) =>
    figure.marks.find(
      (mark) => mark.label && inBox(at, markBox(mark, mark.label))
    );
  const markAt = (figure: Figure, at: Vec) =>
    captionAt(figure, at) ??
    figure.marks.find((mark) => mark.arc && nearPolyline(at, mark.arc)) ??
    figure.marks.find(
      (mark) =>
        mark.lines?.some(({ line }) => nearPolyline(at, line)) ||
        mark.squares?.some((square) => nearPolyline(at, square)) ||
        (mark.dot &&
          Math.hypot(at[0] - mark.dot[0], at[1] - mark.dot[1]) <= NEAR)
    ) ??
    (nameAt(figure, at) ? null : shadeAt(figure, at)) ??
    null;
  const nameAt = (figure: Figure, at: Vec) =>
    figure.names.find((name) => inBox(at, nameBox(name))) ?? null;
  /** What Label puts a length on under a pixel: a segment, an edge, or a round
   * side's outline, with its length and its line on the screen. */
  const lengthTargetAt = (p: Projection, figure: Figure, at: Vec) => {
    const marks = shown();
    for (const mark of figure.marks) {
      if (mark.type !== 'segment') continue;
      const line = mark.lines?.find(
        ({ line }) => offLine(at, line).off <= NEAR
      )?.line;
      if (!line) continue;
      const segment = marks.find(({ id }) => id === mark.id);
      if (segment?.type !== 'segment') continue;
      const [a, b] = [
        pointOf(p.solid, segment.from),
        pointOf(p.solid, segment.to),
      ];
      if (a && b)
        return {
          at: { segment: segment.id } as LengthAt,
          length: length3(sub(a, b)),
          screen: line,
        };
    }
    for (const [, { edge, part }] of p.solid.markable) {
      const [a, b] = edge.map((corner) => p.solid.parts[part].corners[corner]);
      const screen: [Vec, Vec] = [p.points[a], p.points[b]];
      if (offLine(at, screen).off <= NEAR)
        return {
          at: { edge, part } as LengthAt,
          length: length3(sub(p.solid.vertices[a], p.solid.vertices[b])),
          screen,
        };
    }
    for (const part of p.solid.parts.keys())
      for (const outline of sideOutlines(p, part))
        if (offLine(at, outline.line).off <= NEAR)
          return {
            at: { part, side: outline.side } as LengthAt,
            length: outline.length,
            screen: outline.line,
          };
    return null;
  };

  // ------------------------------------------------------------ typing

  const openField = (
    at: Vec,
    text: string,
    font: string,
    commit: (text: string) => void,
    fresh = false
  ) => {
    typing = { at, commit, font, fresh, text };
    drawControls();
    const field = controls.querySelector<HTMLInputElement>('.capy-chart-label');
    field?.focus();
    field?.select();
  };
  const commitTyping = (field: HTMLInputElement) => {
    const open = typing;
    if (!open) return;
    typing = null;
    const text = field.value.trim().slice(0, SOLID_TEXT_MAX);
    if (open.fresh || text !== open.text) open.commit(text);
    drawControls();
    redraw();
  };
  /** A label's or point's text typed onto its mark as it reads now: none takes
   * a length away and leaves an angle its arc and a point its dot. */
  const relabel =
    (id: string, join = false) =>
    (text: string) => {
      const marks = model.markList;
      const mark = marks.find((one) => one.id === id);
      if (mark?.type === 'sectionLabel' || mark?.type === 'section') {
        if (!mark.measure) return;
        const next = { ...mark };
        if (text) next.text = text;
        else delete next.text;
        writeMarks(withMark(marks, next, model.form));
        return;
      }
      if (!mark || !('text' in mark)) return;
      writeMarks(
        !text && (mark.type === 'length' || mark.type === 'text')
          ? withoutMark(marks, id)
          : withMark(marks, { ...mark, text }, model.form),
        join
      );
    };
  /** A corner's name typed onto the name it shows (`named`), else a new one
   * stored as marks are; its letter back takes the name away. */
  const rename =
    (corner: CornerRef, letter: string, named: string | undefined) =>
    (text: string) => {
      if (
        named &&
        text === letter &&
        !model.markList.some(
          (m) =>
            m.id === named &&
            (m.size !== undefined ||
              m.labelOffset ||
              (m.type === 'name' && m.leader))
        )
      )
        writeMarks(withoutMark(model.markList, named));
      else if (named) relabel(named)(text);
      else if (text !== letter)
        addMark({ at: corner, id: '', text, type: 'name' });
    };
  const editCaption = (id: string) => {
    chosen = id;
    drawControls();
    const field = controls.querySelector<HTMLInputElement>(
      '.capy-solid-label-field input'
    );
    field?.focus();
    field?.select();
    redraw();
  };
  const nameAngle = (next: SolidMark[] | null, id: string) => {
    if (!next) return;
    newAngle = id;
    editCaption(id);
  };

  // ------------------------------------------------------------ clicks

  /** What the pointer catches with the tool in hand: Segment's second point
   * catches from its first; Angle's first takes points alone. */
  const caughtAt = (p: Projection, figure: Figure, at: Vec): Caught | null => {
    const first =
      picked?.type === 'points' && tool === 'segment'
        ? pointOf(p.solid, picked.refs[0])
        : null;
    return catchAt(p, figure, shown(), at, {
      from: first,
      points: tool === 'angle' && !picked,
    });
  };
  /** The faces an Angle's next click may take, from what it picked. */
  const takesFace = (p: Projection) => {
    if (picked?.type === 'line') {
      const [a, b] = picked.line.map((ref) => pointOf(p.solid, ref));
      return (flat: Parameters<typeof lineOnFace>[2]) =>
        !!(a && b && lineOnFace(p.solid, [a, b], flat));
    }
    if (picked?.type === 'face') {
      const first = flatOf(p.solid, picked.face);
      return (flat: Parameters<typeof lineOnFace>[2]) =>
        !!(first && facesBend(p.solid, first, flat));
    }
    // A first face: one with straight sides, for an angle with another.
    return (flat: Parameters<typeof lineOnFace>[2]) => flat.radius === null;
  };

  const startRound = (editing?: Extract<PlacedMark, { type: 'section' }>) => {
    letGo();
    tool = 'select';
    pointer = null;
    round = new RoundCut(model.form, planeSnapshot(), editing);
    drawControls();
    redraw();
  };

  // An untouched vertex gets its ordinary name mark only when the drag commits.
  const automaticName = (name: Figure['names'][number]) =>
    name.corner && !name.mark
      ? storedMark(model.form, {
          at: name.corner,
          id: '',
          text: name.text,
          type: 'name',
        })
      : undefined;
  const clickSelect = (figure: Figure, at: Vec) => {
    const caption = captionAt(figure, at);
    const name = caption ? null : nameAt(figure, at);
    const mark = name ? null : (caption ?? markAt(figure, at));
    if (tool === 'erase') {
      const marks = model.markList;
      if (mark) writeMarks(withoutMark(marks, mark.id));
      else if (name?.mark) writeMarks(withoutMark(marks, name.mark));
      return;
    }
    if (
      mark?.type === 'section' &&
      !(mark.label && inBox(at, markBox(mark, mark.label)))
    ) {
      const active = shown().find((m) => m.id === mark.id);
      if (active?.type === 'section') startRound(active);
      return;
    }
    newAngle = undefined;
    if (
      mark &&
      (mark.type === 'angle' ||
        mark.type === 'planeAngle' ||
        mark.type === 'lineFace' ||
        mark.type === 'faceAngle' ||
        mark.type === 'text')
    ) {
      editCaption(mark.id);
      return;
    }
    selectedCorner = name?.corner;
    chosen =
      mark?.id ?? name?.mark ?? (name && automaticName(name)?.id) ?? null;
    drawControls();
    const label = mark?.label;
    const p = projection();
    // Choosing another label can resize the phone panel.
    const nameAtNow =
      name &&
      (figureNow(p).names.find((n) =>
        name.mark
          ? n.mark === name.mark
          : n.corner &&
            n.corner.part === name.corner?.part &&
            n.corner.corner === name.corner.corner
      )?.at ??
        name.at);
    if (name?.corner && nameAtNow) {
      const { corner } = name;
      const letter =
        p.solid.corners.find(
          ({ ref }) => ref.part === corner.part && ref.corner === corner.corner
        )?.letter ?? '';
      openField(
        nameAtNow,
        name.text,
        nameFont(name.size),
        rename(corner, letter, name.mark)
      );
    } else if (name?.mark && nameAtNow)
      openField(nameAtNow, name.text, nameFont(name.size), relabel(name.mark));
    else if (mark && label && inBox(at, markBox(mark, label))) {
      const place = figureNow(p).marks.find(({ id }) => id === mark.id)?.label;
      if (place)
        openField(place.at, place.text, labelFont(mark), relabel(mark.id));
    }
    redraw();
  };

  // The tap that commits an inline label must not start a blank label.
  let finishingLabel = false;
  const clickLabel = (p: Projection, figure: Figure, at: Vec) => {
    if (placement === 'auto') {
      const existing = markAt(figure, at);
      if (existing?.type === 'text') {
        pick('select');
        editCaption(existing.id);
        return;
      }
      const target = lengthTargetAt(p, figure, at);
      if (target) {
        labelLength(p, figure, target, labelDimension);
        return;
      }
    }
    if (finishingLabel) return;
    const anchor = textAnchor(p, placement, at);
    if (!anchor) return;
    if (movingText) {
      const old = shown().find((mark) => mark.id === movingText);
      if (old?.type === 'text') {
        const next = { ...old, at: anchor };
        delete next.labelOffset;
        addMark(next);
      }
      pick('select');
      return;
    }
    const form = JSON.stringify(model.form);
    const x = Math.max(64, Math.min(root.clientWidth - 64, at[0]));
    openField([x, at[1]], '', fontFor('length'), (text) => {
      if (text && form === JSON.stringify(model.form))
        addMark({ at: anchor, id: crypto.randomUUID(), text, type: 'text' });
    });
  };

  const labelLength = (
    p: Projection,
    figure: Figure,
    target: { at: LengthAt; length: number },
    dimension?: Dimension
  ) => {
    const on = shown().find(
      (one) => one.type === 'length' && sameLengthAt(one.at, target.at)
    );
    if (on) {
      const label = figure.marks.find(({ id }) => id === on.id)?.label;
      if (label)
        openField(
          label.at,
          label.text,
          fontFor('length', label.size),
          relabel(on.id)
        );
      return;
    }
    const text = m.drawing_board_solid_length_is({
      length: shownLength(target.length),
    });
    const { at: where } = target;
    const id = crypto.randomUUID();
    const labelled = (typed: string): SolidMark | null => {
      const mark = {
        at: where,
        id,
        text: typed,
        type: 'length' as const,
        ...(dimension ? { dimension } : {}),
      };
      if (!('segment' in where)) return storedMark(model.form, mark);
      // A length belongs to exactly the same parts as its segment. A
      // peer can remove the segment between opening and committing the field.
      const on = model.markList.find(
        (one) => one.id === where.segment && one.type === 'segment'
      )?.on;
      return on ? { ...mark, on } : null;
    };
    const preview = labelled(text);
    if (!preview) return;
    const place = figureOf(p, model.hiddenEdges, [
      ...model.markList,
      preview,
    ]).marks.find((one) => one.id === id)?.label?.at;
    if (place)
      openField(
        place,
        text,
        fontFor('length'),
        (typed) => {
          const mark = typed && labelled(typed);
          if (mark) addMark(mark);
        },
        true
      );
  };

  const clickPoint = (p: Projection, figure: Figure, at: Vec) => {
    const caught = caughtAt(p, figure, at);
    if (!caught || caught.named) return;
    const taken = new Set(figure.names.map(({ text }) => text));
    addMark({
      at: caught.ref,
      id: crypto.randomUUID(),
      text: freeName(taken, caught.of),
      type: 'point',
    });
  };

  const clickSegment = (p: Projection, figure: Figure, at: Vec) => {
    const caught = caughtAt(p, figure, at);
    if (!caught) {
      picked = null;
      return;
    }
    if (picked?.type !== 'points') {
      picked = { refs: [caught.ref], type: 'points' };
      return;
    }
    const [from] = picked.refs;
    const to = caught.ref;
    if (samePoint(p, from, to)) return;
    picked = null;
    const twin = shown().some(
      (one) =>
        one.type === 'segment' &&
        ((samePoint(p, one.from, from) && samePoint(p, one.to, to)) ||
          (samePoint(p, one.from, to) && samePoint(p, one.to, from)))
    );
    if (!twin)
      addMark({ ...pen, from, id: crypto.randomUUID(), to, type: 'segment' });
  };

  const clickAngle = (p: Projection, figure: Figure, at: Vec) => {
    if (!picked) {
      const existing = markAt(figure, at);
      if (
        existing &&
        (existing.type === 'angle' ||
          existing.type === 'planeAngle' ||
          existing.type === 'lineFace' ||
          existing.type === 'faceAngle') &&
        ((existing.arc && nearPolyline(at, existing.arc)) ||
          (existing.label && inBox(at, markBox(existing, existing.label))))
      ) {
        newAngle = undefined;
        editCaption(existing.id);
        return;
      }
    }
    if (chosen) {
      chosen = null;
      newAngle = undefined;
      drawControls();
    }
    if (!picked) {
      const caught = caughtAt(p, figure, at);
      const line = caught ? null : lineAt(p, figure, shown(), at);
      const flat = caught || line ? null : faceAt(p, at, takesFace(p));
      if (caught) picked = { refs: [caught.ref], type: 'points' };
      else if (line) picked = { ...line, type: 'line' };
      else if (flat) picked = { face: faceRef(p, flat), type: 'face' };
      return;
    }
    const id = crypto.randomUUID();
    if (picked.type === 'points') {
      const caught = caughtAt(p, figure, at);
      if (!caught) {
        picked = null;
        return;
      }
      if (picked.refs.some((ref) => samePoint(p, ref, caught.ref))) return;
      const refs = [...picked.refs, caught.ref];
      if (refs.length < 3) {
        picked = { refs, type: 'points' };
        return;
      }
      picked = null;
      const angle = refs as [PointRef, PointRef, PointRef];
      nameAngle(addMark({ at: angle, id, text: 'θ', type: 'angle' }), id);
      return;
    }
    const flat = faceAt(p, at, takesFace(p));
    const was = picked;
    picked = null;
    if (!flat) return;
    const face = faceRef(p, flat);
    nameAngle(
      addMark(
        was.type === 'line'
          ? { face, id, line: was.line, text: 'θ', type: 'lineFace' }
          : { faces: [was.face, face], id, text: 'θ', type: 'faceAngle' }
      ),
      id
    );
  };

  const selectPart = (state: Reshape, selection: Selection) => {
    if (state.drag) return;
    state.selection = selection;
    state.blocked = false;
    drawControls();
    redraw();
  };
  const canShape = (part: Custom) =>
    root.isConnected &&
    !gfx.doc.readonly &&
    gfx.getElementById(model.id) === model &&
    !model.isLocked() &&
    JSON.stringify(surface()) === JSON.stringify(part);

  // A split changes face references. Give only that topology a fresh id,
  // keeping this local selection while Undo restores the earlier marks.
  const writeMove = (state: Reshape, part: Custom, next: Surface) => {
    if (!canShape(part) || state !== reshape || state.drag) return;
    const result = state.free
      ? rejoinFlatFaces(next, state.free.original)
      : next;
    const split = next.faces.length !== part.faces.length || next !== result;
    const id = split ? newPartId() : part.id;
    if (split) {
      const sel = state.selection;
      if (sel.kind === 'edge') {
        const [a, b] = edgesOf(part)[sel.index];
        const index = edgesOf(result).findIndex(
          ([x, y]) => edgeKey(a, b) === edgeKey(x, y)
        );
        state.selection = index < 0 ? firstVertex : { index, kind: 'edge' };
      }
      if (sel.kind === 'face' && result !== next) {
        const index = result.faces.findIndex((face) =>
          part.faces[sel.index].every((i) => face.includes(i))
        );
        state.selection = index < 0 ? firstVertex : { index, kind: 'face' };
      }
      if (state.free) state.free.faces = result.faces;
      pickedOn = id + ':surface';
    }
    // A hand-edited surface no longer represents its saved hinge layout; a
    // cut's dots follow the corners they meet.
    writeForm([
      carryDiscarded(part, {
        faces: result.faces,
        id,
        kind: 'surface',
        vertices: result.vertices,
      }),
    ]);
  };

  const grabText = (at: Vec): Grab | undefined => {
    const selected = framed;
    if (!selected || selected.id !== chosen) return;
    const corner = frameCornerAt(selected.box, at);
    if (corner === null) return;
    const { id, size, automatic } = selected;
    const drag = { corner, id, size };
    sizing = drag;
    const { TEXT_SIZE_MIN, TEXT_SIZE_MAX } = BOARD_CATALOG.limits;
    return {
      end: (commit) => {
        if (sizing !== drag) return;
        sizing = undefined;
        if (commit && chosen === id && drag.size !== size) {
          // Keep concurrent changes to the caption, attachment or measurement.
          const mark = model.markList.find((m) => m.id === id) ?? automatic;
          if (
            mark &&
            mark.type !== 'shade' &&
            mark.type !== 'segment' &&
            (mark.type !== 'section' || mark.measure)
          ) {
            newAngle = undefined;
            addMark({ ...mark, size: drag.size });
          }
        }
        redraw();
      },
      move: (to) => {
        if (sizing !== drag) return;
        drag.size = draggedSize(size, selected.at, at, to, [
          TEXT_SIZE_MIN,
          TEXT_SIZE_MAX,
        ]);
        redraw();
      },
    };
  };
  // A tap keeps the usual editor. Drag from anywhere on a label, even if
  // a segment is under the text. The only document write is on release.
  const grabPosition = (at: Vec): Grab | undefined => {
    if (tool !== 'select' || round || planes || !visibleLabels) return;
    const { figure, frame: bounds } = visibleLabels;
    const mark = captionAt(figure, at);
    const name = mark ? null : nameAt(figure, at);
    const label = mark?.label ?? name;
    if (!label) return;
    const automatic = name && automaticName(name);
    const id = mark?.id ?? name?.mark ?? automatic?.id;
    if (!id) return;
    const source = model.markList.find((m) => m.id === id) ?? automatic;
    if (!source) return;
    const drag: { preview?: SolidMark } = {};
    draggingLabel = drag;
    let target = label.at;
    const moved = (m: SolidMark) =>
      repositionLabel(m, bounds, target, label.anchor);
    return {
      end: (commit, tap) => {
        if (draggingLabel !== drag) return;
        draggingLabel = undefined;
        if (tap) {
          click(at);
          return;
        }
        const latest = model.markList.find((m) => m.id === id) ?? automatic;
        if (
          commit &&
          latest &&
          latest.type === source.type &&
          !gfx.doc.readonly &&
          !model.isLocked()
        ) {
          const next = moved(latest);
          if (next) addMark(next);
        }
        redraw();
      },
      move: (to) => {
        if (draggingLabel !== drag) return;
        target = [label.at[0] + to[0] - at[0], label.at[1] + to[1] - at[1]];
        drag.preview = moved(source) ?? undefined;
        redraw();
      },
    };
  };

  const grabHandle = (at: Vec): Grab | undefined => {
    if (!reshape) return grabText(at) ?? grabPosition(at);
    const state = reshape;
    const part = surface();
    if (!state || !part || !canShape(part)) return;
    if (state.draft) {
      const draft = state.draft;
      if (draft.op.mode !== 'raise') return;
      return grabRaise(draft, projection(), at, () => {
        if (reshape !== state || state.draft !== draft) return;
        drawControls();
        redraw();
      });
    }
    const p = projection();
    if (!p.scale) return;
    const free = state.free;
    const hit = handleAt(part, state.selection, p, at, !!free);
    if (!hit) return;
    const current = state.selection;
    const multi = free?.multi && hit.kind === 'vertex';
    const already =
      multi &&
      current.kind === 'vertex' &&
      selectedIndices(part, current).includes(hit.index);
    const selection: Selection = multi
      ? already
        ? current
        : toggleVertex(current, hit.index)
      : hit.kind === 'edge'
        ? { ...hit, ends: edgesOf(part)[hit.index] }
        : hit;
    selectPart(state, selection);
    const moving = selectedIndices(part, selection);
    const vertex = part.vertices.findIndex((_, i) => !moving.includes(i));
    const drag: NonNullable<Reshape['drag']> = { before: part };
    state.drag = drag;
    return {
      end: (commit, tap) => {
        if (reshape !== state || state.drag !== drag) return;
        state.drag = undefined;
        if (tap && already) state.selection = toggleVertex(current, hit.index);
        else if (selection.kind === 'edge')
          state.selection = { index: selection.index, kind: 'edge' };
        if (
          commit &&
          drag.preview &&
          canShape(part) &&
          JSON.stringify(drag.preview.vertices) !==
            JSON.stringify(part.vertices)
        )
          writeMove(state, part, drag.preview);
        if (!commit) state.blocked = false;
        drawControls();
        redraw();
      },
      move: ([x, y]) => {
        if (reshape !== state || state.drag !== drag) return;
        const by = dragDelta(
          part,
          selection,
          p.turn,
          [(x - at[0]) / p.scale, (y - at[1]) / p.scale],
          free
        );
        const snap =
          by && state.snap && (selection.kind === 'vertex' || free)
            ? snapVertex(
                part,
                hit.kind === 'vertex' ? hit.index : moving[0],
                by,
                p.turn,
                p.scale,
                free ? { axis: free.axis, selection } : undefined
              )
            : null;
        drag.guide = snap?.guide;
        const next =
          snap?.shape ?? (by && translated(part, selection, by, !!free));
        state.blocked = !next;
        drag.preview = next ? { ...next, id: part.id } : undefined;
        drag.hold =
          next && vertex >= 0
            ? { at: p.points[vertex], scale: p.scale, vertex }
            : undefined;
        redraw();
      },
    };
  };

  const click = (at: Vec) => {
    if (round) return;
    if (division) {
      division.pick(projection(), at);
      drawControls();
      redraw();
      return;
    }
    if (planes && !planes.direct) {
      planes.pick(planes.hit(projection(), at));
      drawControls();
      redraw();
      return;
    }
    if (reshape) {
      const p = projection();
      if (reshape.draft) {
        draftClick(reshape.draft, p, view.frame(room(), 12), at);
        drawControls();
        redraw();
        return;
      }
      const part = surface();
      if (!part || reshape.free?.multi) return;
      let edge = -1,
        distance = 9;
      for (const [index, [a, b]] of edgesOf(part).entries()) {
        if (!p.solid.edges.has(edgeKey(a, b))) continue;
        const { off } = offLine(at, [p.points[a], p.points[b]]);
        if (off < distance) {
          edge = index;
          distance = off;
        }
      }
      if (edge >= 0) {
        selectPart(reshape, { index: edge, kind: 'edge' });
        return;
      }
      const flat = frontFace(p, at)?.flat;
      if (flat)
        selectPart(reshape, { index: faceRef(p, flat).face, kind: 'face' });
      return;
    }
    if (tool === 'select' || tool === 'erase') {
      clickSelect(figureNow(projection()), at);
      return;
    }
    const p = projection();
    const figure = figureNow(p);
    if (tool === 'label') clickLabel(p, figure, at);
    else if (tool === 'point') clickPoint(p, figure, at);
    else if (tool === 'segment') clickSegment(p, figure, at);
    else clickAngle(p, figure, at);
    redraw();
  };

  const pick = (id: Tool) => {
    if (reshape?.draft || reshape?.drag) return;
    reshape = undefined;
    letGo();
    placement = 'auto';
    tool = id;
    pointer = null;
    drawControls();
    redraw();
  };
  const projectionName = (t: Turn) =>
    t.depthScale
      ? 'oblique'
      : t.pitch === VIEWS.iso.pitch && t.yaw === VIEWS.iso.yaw
        ? 'iso'
        : 'parallel';
  const setTurn = (next: Turn) => {
    if (reshape?.drag || reshape?.draft?.op.mode === 'base') return;
    if (reshape?.draft?.op.mode === 'net') {
      reshape.draft.op.turn = settledTurn(next);
      redraw();
      return;
    }
    if (reshape) reshape.faceOn = false;
    const previous = projectionName(turn);
    turn = settledTurn(next);
    turned = true;
    if (previous !== projectionName(turn)) drawControls();
    controls
      .querySelectorAll<HTMLInputElement>('.capy-solid-turn input')
      .forEach((field) => {
        if (!field.matches(':focus'))
          field.value = rounded(turn[field.name as 'pitch' | 'yaw']);
      });
    redraw();
  };

  // Move focus off the previous field on touch-down, as a mouse would.
  // A synthetic mousedown after pointerup would blur the newly opened label.
  canvas.addEventListener('pointerdown', (event) => {
    finishingLabel = tool === 'label' && typing !== null;
    if (event.pointerType !== 'touch') return;
    event.preventDefault();
    controls.querySelector<HTMLElement>(':focus')?.blur();
  });

  turnByDrag(canvas, root, {
    click,
    grab: grabHandle,
    hover: (at) => {
      if (reshape?.draft?.op.mode === 'net') {
        reshape.draft.op.hover = at ?? undefined;
        redraw();
        return;
      }
      if (reshape) return;
      pointer = at;
      redraw();
    },
    redraw: () => redraw(),
    turn: shownTurn,
    turned: setTurn,
    zoom,
  });

  // ------------------------------------------------------------ drawing

  const strokeLine = (line: Vec[]) => {
    ctx.beginPath();
    ctx.moveTo(...line[0]);
    for (const point of line.slice(1)) ctx.lineTo(...point);
    ctx.stroke();
  };
  const fillFace = (p: Projection, face: FaceRef | null) => {
    const flat = face && flatOf(p.solid, face);
    if (!flat) return;
    ctx.save();
    ctx.fillStyle = LIT_FACE;
    ctx.beginPath();
    const corners = flat.corners.map((id) => p.points[id]);
    ctx.moveTo(...corners[0]);
    for (const corner of corners.slice(1)) ctx.lineTo(...corner);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  };
  const dotAt = ([x, y]: Vec, r = 4) => {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  };

  /** What a placing tool shows: the points picked, the line to what the
   * pointer catches, its ring and tag, and the angle reading. */
  const drawPlacing = (p: Projection, figure: Figure, width: number) => {
    const caught = pointer && caughtAt(p, figure, pointer);
    const pickedPoints =
      picked?.type === 'points'
        ? picked.refs.flatMap((ref) => {
            const at = pointOf(p.solid, ref);
            return at ? [at] : [];
          })
        : [];
    const chain = pickedPoints.map(p.onScreen);
    ctx.lineWidth = 1.5;
    if (chain.length && (tool === 'segment' || tool === 'angle')) {
      const end = caught?.at ?? pointer;
      if (tool === 'segment' && end) {
        const style = pen.style && pen.style !== 'auto' ? pen.style : 'solid';
        ctx.lineWidth = widthOf({ style, weight: pen.weight ?? 2 });
        ctx.setLineDash(dashOf(style));
        strokeLine([chain[0], end]);
        ctx.setLineDash([]);
        ctx.lineWidth = 1.5;
        if (pen.parallel || pen.ticks)
          for (const arrow of segmentMarks(
            [chain[0], end],
            pen.parallel,
            pen.ticks
          ))
            strokeLine(arrow);
      } else strokeLine([...chain, ...(end ? [end] : [])]);
    }
    for (const point of chain) dotAt(point);
    if (caught) {
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(caught.at[0], caught.at[1], 7, 0, Math.PI * 2);
      ctx.stroke();
      if (caught.tag)
        drawNameChip(ctx, tagText(caught.tag), ...caught.at, width);
    }
    // The angle reading: a segment's to level, an angle's as it would be.
    let reading: { at: Vec; degrees: number } | null = null;
    if (caught && tool === 'segment' && pickedPoints[0]) {
      const d = sub(caught.p, pickedPoints[0]);
      const run = Math.hypot(d[0], d[2]);
      if (length3(d) > 1e-9)
        reading = {
          at: chain[0],
          degrees: (Math.atan2(Math.abs(d[1]), run) * 180) / Math.PI,
        };
    }
    if (caught && tool === 'angle' && pickedPoints.length === 2) {
      const [a, v] = pickedPoints;
      reading = { at: chain[1], degrees: degreesAt(v, a, caught.p) };
    }
    if (reading)
      drawTagChip(
        ctx,
        degreesText(reading.degrees),
        reading.at[0],
        reading.at[1] + 22,
        width
      );
  };

  /** What Angle shows over lines and faces: the line or face picked, the face
   * the pointer is over and the angle it would mark. */
  const drawAngleFaces = (p: Projection, figure: Figure, width: number) => {
    if (picked?.type === 'points') return;
    if (picked?.type === 'line') {
      ctx.lineWidth = 3;
      strokeLine(picked.screen);
    }
    if (picked?.type === 'face') fillFace(p, picked.face);
    if (!pointer) return;
    if (!picked) {
      if (caughtAt(p, figure, pointer)) return;
      const line = lineAt(p, figure, shown(), pointer);
      ctx.lineWidth = 3;
      if (line) strokeLine(line.screen);
      else {
        const flat = faceAt(p, pointer, takesFace(p));
        if (flat) fillFace(p, faceRef(p, flat));
      }
      return;
    }
    const flat = faceAt(p, pointer, takesFace(p));
    if (!flat) return;
    fillFace(p, faceRef(p, flat));
    let reading: { at: Vec; degrees: number } | null = null;
    if (picked.type === 'line') {
      const [a, b] = picked.line.map((ref) => pointOf(p.solid, ref));
      const found = a && b && lineOnFace(p.solid, [a, b], flat);
      if (found)
        reading = {
          at: p.onScreen(found.near),
          degrees: degreesAt(found.near, found.far, found.foot),
        };
    } else {
      const first = flatOf(p.solid, picked.face);
      const bend = first && facesBend(p.solid, first, flat);
      if (bend)
        reading = {
          at: p.onScreen(bend.middle),
          degrees: degreesAt(bend.middle, ...bend.arms),
        };
    }
    if (reading)
      drawTagChip(
        ctx,
        degreesText(reading.degrees),
        reading.at[0],
        reading.at[1] + 22,
        width
      );
  };

  const draw = () => {
    frame = 0;
    const op = reshape?.draft?.op;
    if (op?.mode === 'net' && op.playback) {
      if (advanceNet(op, performance.now())) drawControls();
      if (op.playback) redraw();
    }
    if (reshape?.drag) {
      // The six step buttons describe the stored shape. Only the coordinate
      // readouts and the hint change during a drag.
      const preview = reshape.drag.preview ?? reshape.drag.before;
      const values = selectedPosition(preview, reshape.selection);
      controls.querySelectorAll('output').forEach((field, i) => {
        const text = rounded(values[i]);
        if (field.value !== text) field.value = text;
      });
      const hint = controls.querySelector('.capy-reshape-hint[role="status"]');
      if (hint && hint.hasAttribute('data-blocked') !== reshape.blocked)
        drawControls();
    }
    framed = undefined;
    visibleLabels = undefined;
    if (canvas.style.cursor) canvas.style.cursor = '';
    const { height, width } = shell.sizeCanvas();
    const paper = PAPER[theme.theme];
    ctx.fillStyle = paper.paper;
    ctx.fillRect(0, 0, width, height);
    const p = projection();
    // While picking on a preset, project its real labels and annotations
    // and use the equivalent surface for the cut.
    const part =
      p.form[0].kind === 'surface' ? p.form[0] : reshape?.draft?.source;
    if (reshape && part) {
      const moving = root.hasAttribute('data-turning');
      const plane = reshape.coordinates ? sheetPlane(part) : null;
      if (reshape.coordinates && reshape.draft?.op.mode !== 'base')
        drawGrid(ctx, p, part, plane, paper.ink, paper.paper, moving, room());
      if (reshape.draft) {
        const draftOp = reshape.draft.op;
        if (draftOp.mode !== 'base') {
          const net = draftOp.mode === 'net' ? draftOp : undefined;
          // A cut's kept part shows the names Apply will write.
          let marks =
            onOriginal(draftOp) || (net && netKeepsMarks(net))
              ? model.markList
              : draftOp.mode === 'cut'
                ? cutNameMarks(reshape.draft.source, p.form)
                : [];
          const label = draftSectionLabel(reshape.draft);
          if (label)
            marks = [
              ...marks,
              storedMark(model.form, {
                ...label,
                id: 'preview',
                type: 'sectionLabel',
              }),
            ];
          const foldedLetters =
            net?.open === 0
              ? net.originalLetters
                ? net.labels
                : LETTERS
              : undefined;
          const preview = figureOf(p, model.hiddenEdges, marks, foldedLetters);
          paintFigure(
            ctx,
            whileTurning(root, preview, !!net?.playback),
            solidInk(paper)
          );
        }
        drawDraft(
          ctx,
          reshape.draft,
          p,
          view.frame(room(), 12),
          paper.ink,
          paper.paper
        );
        return;
      }
      const slots = figureOf(
        p,
        model.hiddenEdges,
        reshape.drag && part.faces.length !== reshape.drag.before.faces.length
          ? []
          : model.markList.filter((mark) => mark.type !== 'name')
      );
      paintFigure(
        ctx,
        whileTurning(root, {
          ...slots,
          names: slots.names.filter((n) => !n.corner),
        }),
        solidInk(paper)
      );
      drawHandles(
        ctx,
        part,
        reshape.selection,
        p,
        moving ? { ...slots, names: [] } : slots,
        reshape.coordinates,
        plane,
        paper.paper,
        paper.ink,
        !!reshape.free
      );
      const guide = reshape.drag?.guide;
      if (guide) {
        const to = modelPoint(part, p, guide.to);
        ctx.save();
        ctx.strokeStyle = '#1e96eb';
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 3]);
        strokeLine([modelPoint(part, p, guide.from), to]);
        if (guide.reference)
          strokeLine(guide.reference.map((v) => modelPoint(part, p, v)));
        ctx.setLineDash([]);
        const hint = {
          midpoint: m.drawing_board_build_midpoint,
          parallel: m.drawing_board_build_parallel,
          perpendicular: m.drawing_board_build_perpendicular,
          vertex: m.drawing_board_build_vertex,
        }[guide.kind];
        drawTagChip(ctx, hint(), to[0], to[1] - 38, width);
        ctx.restore();
      }
      return;
    }
    if (round) {
      const cut = round.mark;
      let marks = model.markList;
      if (cut)
        marks = [
          ...marks.filter((m) => m.id !== cut.id),
          storedMark(model.form, cut),
        ];
      paintFigure(
        ctx,
        whileTurning(root, figureOf(p, model.hiddenEdges, marks)),
        solidInk(paper)
      );
      return;
    }
    const preview = planes?.preview;
    const moved = draggingLabel?.preview;
    const figure = moved
      ? figureOf(
          p,
          model.hiddenEdges,
          model.markList.some((m) => m.id === moved.id)
            ? model.markList.map((m) => (m.id === moved.id ? moved : m))
            : [...model.markList, moved]
        )
      : preview
        ? figureOf(p, model.hiddenEdges, [
            ...model.markList,
            storedMark(model.form, preview.mark),
          ])
        : figureNow(p);
    // The figure is local to this draw. Preview at the original centre, then
    // run collision placement at the new size once on release.
    if (chosen && !preview) {
      const mark = figure.marks.find((m) => m.id === chosen);
      if (mark?.label) {
        if (sizing?.id === chosen) mark.label.size = sizing.size;
        framed = {
          at: mark.label.at,
          box: markBox(mark, mark.label),
          id: chosen,
          size: labelSize(mark.type, mark.label.size),
        };
      } else {
        const name = figure.names.find(
          (n) =>
            n.mark === chosen ||
            (selectedCorner &&
              n.corner?.part === selectedCorner.part &&
              n.corner.corner === selectedCorner.corner &&
              automaticName(n)?.id === chosen)
        );
        if (name) {
          if (sizing?.id === chosen) name.size = sizing.size;
          framed = {
            at: name.at,
            automatic: automaticName(name),
            box: nameBox(name),
            id: chosen,
            size: name.size ?? 14,
          };
        }
      }
    }
    paintFigure(ctx, whileTurning(root, figure), solidInk(paper));
    if (root.hasAttribute('data-turning')) return;
    ctx.save();
    ctx.strokeStyle = BLUE;
    ctx.fillStyle = BLUE;
    ctx.lineCap = 'round';
    if (division) {
      ctx.lineWidth = 2;
      division.highlight(p, pointer, strokeLine, dotAt);
      ctx.restore();
      return;
    }
    if (planes && !planes.direct) {
      ctx.lineWidth = 3;
      planes.highlight(p, pointer, fillFace, strokeLine, dotAt);
      ctx.restore();
      return;
    }
    if (tool === 'select')
      visibleLabels = { figure, frame: p.textFrame ?? p.frame };
    // What a click would pick, and what Select picked.
    const lit = new Set<string>();
    if (chosen) lit.add(chosen);
    if (pointer && (tool === 'select' || tool === 'erase')) {
      const hovered = markAt(figure, pointer);
      const name = hovered ? null : nameAt(figure, pointer);
      if (hovered) lit.add(hovered.id);
      else if (name?.mark && tool === 'erase') lit.add(name.mark);
    }
    ctx.lineWidth = 3;
    for (const mark of figure.marks) {
      if (!lit.has(mark.id)) continue;
      if (mark.shade) strokeLine([...mark.shade, mark.shade[0]]);
      for (const line of mark.lines ?? []) {
        ctx.lineWidth = widthOf(line) + 1;
        ctx.setLineDash(dashOf(line.style));
        strokeLine(line.line);
      }
      ctx.setLineDash([]);
      ctx.lineWidth = 3;
      for (const line of [
        ...(mark.arc ? [mark.arc] : []),
        ...(mark.squares ?? []),
        ...(mark.chevrons ?? []),
      ])
        strokeLine(line);
      if (mark.dot) {
        ctx.beginPath();
        ctx.arc(mark.dot[0], mark.dot[1], 7, 0, Math.PI * 2);
        ctx.stroke();
      }
      if (mark.label && mark.id !== framed?.id) {
        const box = markBox(mark, mark.label);
        ctx.lineWidth = 1;
        ctx.strokeRect(box.x, box.y, box.w, box.h);
        ctx.lineWidth = 3;
      }
    }
    if (
      moved ||
      (pointer &&
        tool === 'select' &&
        (captionAt(figure, pointer) || nameAt(figure, pointer)))
    )
      canvas.style.cursor = 'move';
    if (framed) {
      const { box } = framed;
      drawTextFrame(
        ctx,
        box,
        getComputedStyle(canvas).getPropertyValue('--affine-primary-color'),
        paper.paper
      );
      const corner = sizing?.corner ?? (pointer && frameCornerAt(box, pointer));
      if (corner != null) canvas.style.cursor = CORNER_CURSOR[corner];
      if (sizing)
        drawChip(
          ctx,
          `${sizing.size} px`,
          box.x + box.w / 2,
          box.y - 15,
          width
        );
    }
    if (pointer && tool === 'label') {
      const target = placement === 'auto' && lengthTargetAt(p, figure, pointer);
      if (target) strokeLine(target.screen);
      else {
        const anchor = textAnchor(p, placement, pointer);
        if (anchor && !('x' in anchor)) {
          if ('face' in anchor && placement === 'face') fillFace(p, anchor);
          if ('edge' in anchor)
            strokeLine(
              anchor.edge.map(
                (i) => p.points[p.solid.parts[anchor.part].corners[i]]
              )
            );
          const q = pointOf(p.solid, anchor);
          if (q) dotAt(p.onScreen(q));
        }
      }
    }
    if (tool === 'angle') drawAngleFaces(p, figure, width);
    if (
      tool === 'point' ||
      tool === 'segment' ||
      (tool === 'angle' && (!picked || picked.type === 'points'))
    )
      drawPlacing(p, figure, width);
    ctx.restore();
  };
  const redraw = () => {
    frame ||= requestAnimationFrame(draw);
  };

  // ------------------------------------------------------------ the panel

  /** The parts written as one value, alone: the marks on a part that came off
   * stay hidden, so a peer's form winning or Undo shows them again, and Clear
   * all takes them. */
  const writeForm = (next: SolidForm, marks?: SolidMark[]) => {
    if (!isSolidForm(next, isId)) return;
    letGo();
    shell.write(() => {
      model.form = next;
      if (marks) model.writeMarks(marks);
    });
  };
  /** The marks with a cut's corner names (`cutNameMarks`), within the caps. */
  const cutNames = (source: Surface, next: SolidForm) => {
    let marks: SolidMark[] | null = model.markList;
    for (const name of cutNameMarks(source, next))
      if (marks) marks = withMark(marks, name, next);
    return marks ?? undefined;
  };
  const tops = () => model.form.slice(1) as SolidTop[];
  /** The parts from `base` and `rest`: those that no longer fit come off too,
   * as a toast says. */
  const restackTo = (base: SolidBase, rest: SolidTop[]) => {
    const next = restack(base, rest);
    writeForm(next);
    if (next.length <= rest.length)
      userToast({
        title: m.drawing_board_solid_parts_dropped(),
        variant: 'warning',
      });
  };
  /** The bottom part's kind, keeping its id, so the marks made on its other
   * kind stay for a change back. */
  const setKind = (kind: SolidKind) => {
    if (kind !== model.form[0].kind)
      restackTo({ ...NEW_PARTS[kind], id: model.form[0].id }, tops());
  };
  /** A stacked part's kind, keeping its id and height; None takes it away. */
  const setTop = (index: number, value: string) => {
    const rest = tops();
    const was = rest[index - 1];
    if (value === was.kind) return;
    if (value) {
      const next = { ...NEW_TOPS[value as TopKind], id: was.id };
      if ('h' in next && 'h' in was) next.h = was.h;
      rest[index - 1] = next;
    } else rest.splice(index - 1, 1);
    restackTo(model.form[0], rest);
  };
  const addTop = () => {
    const [kind] = topsFor(model.form);
    if (kind)
      writeForm(
        restack(model.form[0], [
          ...tops(),
          { ...NEW_TOPS[kind], id: newPartId() },
        ])
      );
  };
  /** A size typed, kept in range; what isn't a number puts the size back
   * (the field shows the stored size after a commit). */
  const setSize = (index: number, key: SizeKey, typed: string) => {
    const { form } = model;
    const part = form[index];
    const was = sizeOf(part, key);
    const value = Math.max(
      SOLID_SIZE_MIN,
      Math.min(SOLID_SIZE_MAX, typed.trim() ? Number(typed) : Number.NaN)
    );
    const next = form.map((one, i) =>
      i === index ? { ...one, [key]: value } : one
    ) as unknown as SolidForm;
    if (isSolidForm(next, isId) && value !== was) writeForm(next);
  };
  const setLook = (look: HiddenEdges) => {
    if (look !== model.hiddenEdges)
      shell.write(() => {
        model.hiddenEdges = look;
      });
  };

  const sizeRows = (form: SolidForm, index: number) => {
    const part: SolidPart = form[index];
    return partSizes(form, index).map((key) => {
      const name = SIZE_NAMES[part.kind][key]?.() ?? '';
      return html`<label>
          <span>${name}</span>
          ${numberField({
            ariaLabel: name,
            max: SOLID_SIZE_MAX,
            min: SOLID_SIZE_MIN,
            onCommit: (typed) => setSize(index, key, typed),
            step: SIZE_STEP,
            value: rounded(sizeOf(part, key) ?? 0),
          })}
        </label>`;
    });
  };
  /** A stacked part's row: what its face below takes, or None. */
  const topRow = (form: SolidForm, index: number) => {
    const face = topFaceOf(form[index - 1].kind);
    const kind = form[index].kind;
    return html`<label class="capy-solid-on-top">
        <span>${m.drawing_board_solid_on_top()}</span>
        ${selectField({
          ariaLabel: m.drawing_board_solid_on_top(),
          onChange: (value) => setTop(index, value),
          options: [
            { label: m.drawing_board_solid_none(), value: '' },
            ...(face ? TOPS[face] : []).map((one) => ({
              label: SOLID_KIND_NAMES[one](),
              value: one,
            })),
          ],
          value: kind,
        })}
      </label>
      ${sizeRows(form, index)}`;
  };

  const dimensionRows = (mark?: Extract<SolidMark, { type: 'length' }>) => {
    const offset = mark ? mark.dimension : labelDimension;
    const change = (value: number) => {
      const dimension = value ? (value as Dimension) : undefined;
      if (!mark) {
        labelDimension = dimension;
        drawControls();
        redraw();
        return;
      }
      // Keep the latest text and refs if a peer edited the label.
      const liveMark = model.markList.find((m) => m.id === mark.id);
      if (liveMark?.type !== 'length') return;
      const next = { ...liveMark };
      if (dimension) next.dimension = dimension;
      else delete next.dimension;
      addMark(next);
    };
    const names = [
      m.drawing_board_solid_dimension_text,
      m.drawing_board_solid_dimension_near,
      m.drawing_board_solid_dimension_medium,
      m.drawing_board_solid_dimension_far,
    ];
    const spacing = Math.abs(offset ?? 0);
    return html`<label>
       <span>${m.drawing_board_solid_dimension()}</span>
       ${selectField({
         ariaLabel: m.drawing_board_solid_dimension(),
         onChange: (value) => change(Number(value) * Math.sign(offset ?? 1)),
         options: names.map((name, i) => ({ label: name(), value: String(i) })),
         value: String(spacing),
       })}
     </label>
     <button class="capy-solid-add-button" type="button" ?disabled=${!offset} aria-pressed=${!!offset && offset < 0} @click=${() => offset && change(-offset)}>${m.drawing_board_solid_dimension_flip()}</button>`;
  };
  const labelRows = () => html`
    ${placementRows(model.form, placement, !!movingText, (next) => {
      placement = next;
      drawControls();
      redraw();
    })}
    ${placement === 'auto' ? dimensionRows() : movingText ? html`<button class="capy-solid-add-button" type="button" @click=${() => pick('select')}>${m.action_cancel()}</button>` : nothing}`;
  const captionRows = (mark: Labelled) =>
    labelEditor(
      model.form,
      mark,
      (text) => {
        const join = newAngle === mark.id;
        newAngle = undefined;
        relabel(mark.id, join)(text);
        drawControls();
        redraw();
      },
      (mode) => {
        tool = 'label';
        chosen = null;
        movingText = mark.id;
        placement = mode;
        pointer = null;
        drawControls();
        redraw();
      },
      (key, value) => {
        const current = model.markList.find((m) => m.id === mark.id);
        if (
          !current ||
          !(
            current.type === 'angle' ||
            current.type === 'faceAngle' ||
            current.type === 'lineFace' ||
            current.type === 'planeAngle'
          )
        )
          return;
        const next = { ...current };
        if (value === 1) delete next[key];
        else next[key] = value;
        saveLabel(next);
      }
    );
  const segmentDimension = (id: string) => {
    const length = model.markList.find(
      (mark) =>
        mark.type === 'length' && 'segment' in mark.at && mark.at.segment === id
    );
    if (length?.type === 'length') return dimensionRows(length);
    const add = () => {
      const length = segmentLength(model.form, model.markList, id);
      if (length === null) return;
      const p = projection();
      labelLength(p, figureNow(p), { at: { segment: id }, length }, 2);
    };
    return html`<button class="capy-solid-add-button" type="button" @click=${add}>${m.drawing_board_solid_dimension_add()}</button>`;
  };
  const segmentRows = (current: SegmentPen) => {
    const set = <K extends keyof SegmentPen>(key: K, value: SegmentPen[K]) => {
      const edit = <M extends SegmentPen>(mark: M) => {
        const next = { ...mark, [key]: value };
        if (value === undefined) delete next[key];
        return next;
      };
      if (tool === 'segment') {
        pen = edit(pen);
        drawControls();
        redraw();
      } else {
        // Read again in case of a co-editor's edit or removal.
        const held = model.markList.find((mark) => mark.id === chosen);
        if (held?.type === 'segment') addMark(edit(held));
      }
    };
    const row = <T extends string | number>(
      label: string,
      values: readonly T[],
      names: Record<T, () => string>,
      selected: T,
      pickValue: (value: T) => void
    ) =>
      html`<label>
        <span>${label}</span>
        ${selectField({
          ariaLabel: label,
          onChange: (value) => pickValue(values[Number(value)]),
          options: values.map((value, i) => ({
            label: names[value](),
            value: String(i),
          })),
          value: String(values.indexOf(selected)),
        })}
      </label>`;
    return [
      row(
        m.drawing_board_solid_style(),
        SEGMENT_STYLES,
        {
          auto: m.drawing_board_solid_auto,
          dashed: m.drawing_board_solid_dashed,
          dotted: m.drawing_board_solid_dotted,
          solid: m.drawing_board_solid_solid,
        },
        current.style ?? 'auto',
        (value) => set('style', value)
      ),
      row(
        m.drawing_board_solid_weight(),
        [1, 2, 3] as const,
        {
          1: m.drawing_board_solid_thin,
          2: m.drawing_board_solid_normal,
          3: m.drawing_board_solid_bold,
        },
        current.weight ?? 2,
        (value) => set('weight', value)
      ),
      row(
        m.drawing_board_solid_parallel(),
        [0, 1, 2, 3] as const,
        {
          0: m.drawing_board_solid_none,
          1: () => '1',
          2: () => '2',
          3: () => '3',
        },
        current.parallel ?? 0,
        (value) => set('parallel', value || undefined)
      ),
      row(
        m.graph_mark_ticks(),
        [0, 1, 2, 3] as const,
        {
          0: m.drawing_board_solid_none,
          1: () => '1',
          2: () => '2',
          3: () => '3',
        },
        current.ticks ?? 0,
        (value) => set('ticks', value || undefined)
      ),
    ];
  };

  let viewOpen = false;
  const turnRows = () => html`
    <button class="capy-solid-add-button capy-solid-view-toggle" type="button"
      aria-expanded=${String(viewOpen)}
      @click=${() => {
        viewOpen = !viewOpen;
        drawControls();
        redraw();
      }}>
      <span>${m.drawing_board_solid_view_settings()}</span><span aria-hidden="true">${viewOpen ? '−' : '+'}</span>
    </button>
    <div class="capy-solid-view-options">
    <label><span>${m.drawing_board_solid_projection()}</span>
    ${selectField({
      ariaLabel: m.drawing_board_solid_projection(),
      onChange: (value) =>
        setTurn(
          value === 'iso'
            ? VIEWS.iso
            : value === 'oblique'
              ? VIEWS.oblique
              : { pitch: turn.pitch, yaw: turn.yaw }
        ),
      options: [
        { label: m.drawing_board_solid_orthographic(), value: 'parallel' },
        { label: m.drawing_board_solid_iso(), value: 'iso' },
        { label: m.drawing_board_solid_oblique(), value: 'oblique' },
      ],
      value: projectionName(turn),
    })}</label>
    ${
      turn.depthScale
        ? (['depthAngle', 'depthScale'] as const).map((axis) => {
            const angle = axis === 'depthAngle';
            const name = angle
              ? m.drawing_board_solid_recede()
              : m.drawing_board_solid_scale();
            return html`<label><span>${name}</span>${numberField({
              ariaLabel: name,
              max: angle ? 180 : 100,
              min: angle ? -180 : 0,
              onCommit: (typed) => {
                const value = Number(typed);
                // A depth of 0 is the orthographic view, which the
                // Projection field then shows.
                if (typed.trim() && Number.isFinite(value))
                  setTurn({
                    ...turn,
                    [axis]: angle ? value : Math.max(0, value) / 100,
                  });
                drawControls();
              },
              step: 'any',
              value: rounded(
                angle ? (turn.depthAngle ?? 45) : (turn.depthScale ?? 0) * 100
              ),
            })}</label>`;
          })
        : nothing
    }
    <div class="capy-solid-turn">
    ${(['yaw', 'pitch'] as const).map((axis) => {
      const max = axis === 'pitch' ? PITCH_MAX : 180;
      const name =
        axis === 'yaw'
          ? m.drawing_board_solid_yaw()
          : m.drawing_board_solid_pitch();
      return html`<label>
        <span>${name}</span>
        ${numberField({
          ariaLabel: name,
          max,
          min: -max,
          name: axis,
          // The field then shows the turn as set.
          onCommit: (typed) => {
            const value = typed.trim() ? Number(typed) : Number.NaN;
            if (Number.isFinite(value)) setTurn({ ...turn, [axis]: value });
            drawControls();
          },
          step: 'any',
          value: rounded(turn[axis]),
        })}
      </label>`;
    })}
  </div></div>`;

  const editFaces = async () => {
    const part = model.form[0];
    if (part.kind !== 'surface') return;
    const { editSurface } = await import('./SurfaceEditor');
    const current = () => canShape(part) && !!reshape && !reshape.drag;
    if (!current() || closeSurface) return;
    closeSurface = editSurface(
      root,
      part,
      (next) => {
        if (!current()) return false;
        // Marks name vertices and faces by index, so they stay only while
        // every index means what it did (as a face split hides them).
        const same =
          next.vertices.length === part.vertices.length &&
          JSON.stringify(next.faces) === JSON.stringify(part.faces);
        const id = same ? part.id : newPartId();
        // The pane stays on the solid it was editing, as after a split.
        pickedOn = id + ':surface';
        writeForm([{ ...carryDiscarded(part, next), id }]);
        return true;
      },
      () => {
        closeSurface = undefined;
      }
    );
  };
  const startReshape = (operation?: 'raise' | 'cut' | 'shade' | 'net') => {
    const preset = operation && fromPreset(model.form);
    const part = preset ? { ...preset, id: model.form[0].id } : surface();
    if (!part) return;
    letGo();
    tool = 'select';
    pointer = null;
    reshape = {
      blocked: false,
      coordinates: false,
      draft: operation
        ? {
            op:
              operation === 'net'
                ? beginNet(
                    part,
                    solidOf(model.form).corners.map((c) => c.letter),
                    turn
                  )
                : operation === 'shade'
                  ? {
                      face: 0,
                      labels: solidOf(model.form).corners.map((c) => c.letter),
                      mode: 'shade',
                    }
                  : operation === 'cut'
                    ? {
                        labels: solidOf(model.form).corners.map(
                          (c) => c.letter
                        ),
                        mode: 'cut',
                        sites: [],
                      }
                    : beginRaise(part, 0, 'pyramid'),
            source: part,
          }
        : undefined,
      faceOn: false,
      fromPanel: !!operation,
      selection: firstVertex,
      snap: true,
    };
    drawControls();
    redraw();
  };
  const shapeControls = (state: Reshape, part: Custom) => {
    const refresh = () => {
      drawControls();
      redraw();
    };
    const begin = (op: Operation) => {
      if (!state.drag && canShape(part)) {
        state.draft = { op, source: part };
        refresh();
      }
    };
    const tools = html`<div class="capy-plane-tools">
        <div class="capy-plane-row capy-solid-row">
          <button type="button" class="capy-solid-view" @click=${() => {
            if (state.draft) cancelDraft();
            else exitShape();
          }}>${m.action_back()}</button>
          ${state.draft ? nothing : TOOLS.filter(({ id }) => id === 'point' || id === 'segment' || id === 'angle').map(({ icon, id, label, key }) => html`<button type="button" aria-label=${label()} @click=${() => pick(id)}>${unsafeSVG(mathsIcon(icon))} ${toolTip(label(), key)}</button>`)}
          ${
            state.draft?.op.mode === 'base'
              ? nothing
              : html`<span class="capy-solid-views"><span class="capy-solid-divider"></span>${viewButtons(
                  () => {
                    view.reset();
                    return DEFAULT_TURN;
                  },
                  setTurn
                )}</span>`
          }
        </div>
      </div>`;
    const draft = state.draft;
    if (draft) {
      const current = () =>
        reshape === state &&
        state.draft === draft &&
        canShape(part) &&
        JSON.stringify(part) === JSON.stringify(draft.source);
      return [
        constructionPanel(draft, {
          apply: (shape, keep) => {
            if (!current()) return;
            if (draft.op.mode === 'net') {
              turn = netTurn(draft.op);
              turned = true;
            }
            state.draft = undefined;
            state.selection = firstVertex;
            const id = keep ? part.id : newPartId();
            if (state.fromPanel) reshape = undefined;
            const next: SolidForm = [{ ...shape, id }];
            writeForm(
              next,
              draft.op.mode === 'cut' && !keep
                ? cutNames(draft.source, next)
                : undefined
            );
            if (!state.fromPanel && !reshape) startReshape();
            refresh();
          },
          cancel: cancelDraft,
          marked: shown().length > 0,
          markRegion: (outline, style, label) => {
            if (!current()) return;
            // Validate the whole loop before one undoable write, including
            // any annotations added by a collaborator during the preview.
            let marks = model.markList;
            if (label) {
              const next = withMark(
                marks,
                storedMark(model.form, {
                  ...label,
                  at: outline,
                  id: crypto.randomUUID(),
                  type: 'sectionLabel',
                }),
                model.form
              );
              if (!next) return;
              marks = next;
            }
            if (style !== 'outline') {
              const next = withMark(
                marks,
                storedMark(model.form, {
                  at: outline,
                  id: crypto.randomUUID(),
                  type: 'shade',
                }),
                model.form
              );
              if (!next) return;
              marks = next;
            }
            if (style !== 'fill')
              for (const [i, from] of outline.entries()) {
                const mark = storedMark(model.form, {
                  from,
                  id: crypto.randomUUID(),
                  style: 'solid',
                  to: outline[(i + 1) % outline.length],
                  type: 'segment',
                  weight: 3,
                });
                const next = withMark(marks, mark, model.form);
                if (!next) return;
                marks = next;
              }
            writeMarks(marks);
            cancelDraft();
          },
          refresh,
        }),
        tools,
      ];
    }
    const selected = state.selection;
    const free = state.free;
    const group = selectedIndices(part, selected);
    const edges = edgesOf(part);
    const bends = free ? [] : hinges(part);
    const cut = !free && canSection(part);
    const foldable = part.faces.length === 1 || bends.length > 0;
    const foldHere = () => {
      if (part.faces.length === 1) begin({ mode: 'crease', sites: [] });
      else if (bends.length) {
        const i = bends.findIndex((h) =>
          selected.kind === 'edge'
            ? letters(h.edge) === letters(edges[selected.index])
            : selected.kind === 'face' && h.face === selected.index
        );
        begin(beginFold(part, Math.max(0, i)));
      }
    };
    const fixed =
      !free && selected.kind === 'vertex' && fixedCorner(part, selected.index);
    const shownPart = state.drag?.preview ?? part;
    const xyz = selectedPosition(shownPart, selected);
    const title = (sel: Selection) =>
      sel.kind === 'vertex'
        ? sel.others?.length
          ? m.drawing_board_deform_group({
              names: selectedIndices(part, sel)
                .map((i) => LETTERS[i])
                .join(', '),
            })
          : m.drawing_board_solid_surface_vertex({ name: LETTERS[sel.index] })
        : sel.kind === 'edge'
          ? m.drawing_board_build_edge({ name: letters(edges[sel.index]) })
          : m.drawing_board_solid_surface_face({
              name: part.faces[sel.index].map((i) => LETTERS[i]).join(''),
            });
    const options: Selection[] = [
      ...part.vertices.map((_, index) => ({ index, kind: 'vertex' as const })),
      ...part.faces.map((_, index) => ({ index, kind: 'face' as const })),
      ...edges.map((_, index) => ({ index, kind: 'edge' as const })),
    ];
    const axisLabels = ['X', 'Y', 'Z'];
    const step = (axis: number, amount: number) => {
      const text = m.drawing_board_solid_surface_shift({
        amount,
        axis: axisLabels[axis],
        name: title(selected),
      });
      const next =
        free?.axis !== undefined && free.axis !== axis
          ? null
          : translated(part, selected, mul(axes[axis], amount), !!free);
      return html`<button type="button" aria-label=${text} title=${text} ?disabled=${!next}
        @click=${() => {
          if (next) writeMove(state, part, next);
        }}>${amount < 0 ? '−' : '+'}</button>`;
    };
    const changeMode = () => {
      if (state.drag) return;
      if (free && selected.kind === 'vertex')
        state.selection = { index: selected.index, kind: 'vertex' };
      state.free = free
        ? undefined
        : { faces: part.faces, multi: false, original: part.faces };
      state.blocked = false;
      refresh();
    };
    const toggleMulti = () => {
      if (!free || state.drag) return;
      free.multi = !free.multi;
      const [index, ...others] = group;
      selectPart(state, {
        index,
        kind: 'vertex',
        others: free.multi ? others : undefined,
      });
    };
    const toggleCoordinates = () => {
      state.coordinates = !state.coordinates;
      state.faceOn = state.coordinates && !!sheetPlane(part);
      drawControls();
      redraw();
    };
    return html`
      <div class="capy-solid-panel capy-reshape" role="group" aria-label=${m.drawing_board_solid_surface_move()}>
        <div class="capy-reshape-head">
          <strong>${free ? m.drawing_board_deform_title() : m.drawing_board_solid_surface_move()}</strong>
          <button type="button" @click=${changeMode}>${free ? m.drawing_board_deform_constrain() : m.drawing_board_deform_start()}</button>
        </div>
        ${
          free
            ? html`<div class="capy-build-actions" role="group" aria-label=${m.drawing_board_deform_lock()}>
          ${[undefined, 0, 1, 2].map(
            (axis) =>
              html`<button type="button" aria-pressed=${free.axis === axis} @click=${() => {
                if (state.drag) return;
                free.axis = axis;
                state.blocked = false;
                refresh();
              }}>${axis === undefined ? m.drawing_board_deform_any() : axisLabels[axis]}</button>`
          )}
        </div>`
            : html`<div class="capy-build-actions">
          <button type="button" @click=${() => begin({ mode: 'base', points: [], spacing: 5 })}>${m.drawing_board_build_draw()}</button>
          <button type="button" ?disabled=${!foldable} title=${foldable ? '' : m.drawing_board_build_flat()} @click=${foldHere}>${m.drawing_board_build_fold()}</button>
          <button type="button" ?disabled=${!cut} title=${cut ? '' : m.drawing_board_build_closed()} @click=${() => begin({ mode: 'cut', sites: [] })}>${m.drawing_board_build_cut()}</button>
        </div>`
        }
        <div class="capy-build-actions capy-deform-pick">
        ${
          free?.multi
            ? html`<span>${title(selected)}</span>`
            : selectField({
                ariaLabel: m.drawing_board_solid_surface_pick(),
                onChange: (value) => selectPart(state, options[Number(value)]),
                options: options.map((opt, i) => ({
                  label: title(opt),
                  value: String(i),
                })),
                value: String(
                  options.findIndex(
                    (opt) =>
                      selected.kind === opt.kind && selected.index === opt.index
                  )
                ),
              })
        }
        ${free ? html`<button type="button" aria-pressed=${free.multi} @click=${toggleMulti}>${m.drawing_board_deform_multi()}</button>` : html`<button type="button" @click=${editFaces}>${m.drawing_board_solid_surface_data()}</button>`}
        </div>
        ${
          free?.multi
            ? html`<div class="capy-build-actions capy-deform-vertices">
          ${part.vertices.map((_, i) => html`<button type="button" aria-pressed=${group.includes(i)} @click=${() => selectPart(state, toggleVertex(selected, i))}>${LETTERS[i]}</button>`)}
        </div>`
            : nothing
        }
        ${!free && selected.kind === 'face' ? html`<div class="capy-reshape-head"><span>${m.drawing_board_build_area({ value: rounded(areaOf(shownPart, part.faces[selected.index])) })}</span><button type="button" @click=${() => begin(beginRaise(part, selected.index, 'prism'))}>${m.drawing_board_build_raise()}</button></div>` : nothing}
        ${
          !free && selected.kind === 'edge'
            ? html`<strong>${m.drawing_board_build_length({ value: rounded(length3(sub(part.vertices[edges[selected.index][0]], part.vertices[edges[selected.index][1]]))) })}</strong>`
            : html`<div class="capy-reshape-fields" role="group" aria-label=${selected.kind === 'face' ? m.drawing_board_solid_surface_centre() : title(selected)}>
          ${xyz.map(
            (n, i) => html`<div>
            <div class="capy-reshape-value"><b>${axisLabels[i]}</b><output aria-label=${axisLabels[i]} .value=${live(rounded(n))}></output></div>
            <div class="capy-reshape-step">${step(i, -SIZE_STEP)}${step(i, SIZE_STEP)}</div>
          </div>`
          )}
        </div>`
        }
        <div class="capy-build-actions">
        <button type="button" aria-pressed=${state.coordinates} @click=${toggleCoordinates}>${m.drawing_board_solid_surface_coordinates()}</button>
        <button type="button" aria-pressed=${state.snap} @click=${() => {
          state.snap = !state.snap;
          refresh();
        }}>${m.drawing_board_build_snap()}</button>
        </div>
        ${free ? nothing : turnRows()}
        ${free && shown().length ? html`<div class="capy-reshape-hint">${m.drawing_board_deform_marks()}</div>` : nothing}
        <div class="capy-reshape-hint" role="status" ?data-blocked=${state.blocked}>
          ${free ? (state.blocked ? m.drawing_board_deform_blocked() : nothing) : fixed ? m.drawing_board_solid_surface_fixed() : state.blocked ? m.drawing_board_solid_surface_blocked() : nothing}
        </div>
      </div>
      ${tools}
    `;
  };
  const formRows = (form: SolidForm) => {
    const preset = fromPreset(form);
    const attach = preset || form[0].kind === 'surface';
    const stack = topsFor(form).length > 0;
    const sizes = sizeRows(form, 0);
    const marked = !!preset && shown().length > 0;
    return html`
    <label>
      <span>${m.drawing_board_solid_kind()}</span>
      ${selectField({
        ariaLabel: m.drawing_board_solid_kind(),
        onChange: (value) => setKind(value as SolidKind),
        options: SOLID_KINDS.map((kind) => ({
          label: SOLID_KIND_NAMES[kind](),
          value: kind,
        })),
        value: form[0].kind,
      })}
    </label>
    ${sizes.length > 1 ? html`<div class="capy-solid-sizes">${sizes}</div>` : sizes}
    ${
      preset
        ? html`<button class="capy-solid-add-button" type="button" @click=${() => {
            if (
              JSON.stringify(form) === JSON.stringify(model.form) &&
              !model.isLocked() &&
              !gfx.doc.readonly
            ) {
              writeForm([{ ...preset, id: newPartId() }]);
              startReshape();
            }
          }}>${m.drawing_board_build_convert()}</button>
          <span class="capy-reshape-hint capy-solid-drag-hint">
            <span aria-hidden=${String(marked)}>${m.drawing_board_label_drag_hint()}</span>
            <span aria-hidden=${String(!marked)}>${m.drawing_board_build_marks()}</span>
          </span>`
        : nothing
    }
    ${form.slice(1).map((_, i) => topRow(form, i + 1))}
    ${form[0].kind === 'surface' ? html`<button type="button" class="capy-solid-add-button" @click=${() => startReshape()}>${m.drawing_board_solid_surface_edit()}</button>` : nothing}
    ${
      attach || stack
        ? html`<div class="capy-solid-actions">
        ${attach ? html`<button type="button" class="capy-solid-add-button" @click=${() => startReshape('raise')}>${m.drawing_board_solid_attach()}</button>` : nothing}
        ${stack ? html`<button class="capy-solid-add-button" type="button" @click=${addTop}>${m.drawing_board_solid_stack()}</button>` : nothing}
        </div>`
        : nothing
    }
    ${
      attach
        ? html`<div class="capy-solid-actions">
      ${preset || (form[0].kind === 'surface' && (form[0].net || canSection(form[0]))) ? html`<button type="button" class="capy-solid-add-button" @click=${() => startReshape('net')}>${m.drawing_board_net()}</button>` : nothing}
      <button type="button" class="capy-solid-add-button" @click=${() => startReshape('shade')}>${m.drawing_board_shade()}</button>
    ${preset || (form[0].kind === 'surface' && canSection(form[0])) ? html`<button type="button" class="capy-solid-add-button" @click=${() => startReshape('cut')}>${m.drawing_board_build_cross_section()}</button>` : nothing}
    </div>`
        : nothing
    }
    ${isRoundKind(form[0].kind) ? html`<button type="button" class="capy-solid-add-button" @click=${() => startRound()}>${m.drawing_board_build_cross_section()}</button>` : nothing}
    ${
      solidOf(form).flats.some((f) => f.radius === null)
        ? html`<button type="button" class="capy-solid-add-button" @click=${() => {
            letGo();
            tool = 'select';
            pointer = null;
            const p = projection();
            planes = new PlaneGuide(
              p,
              figureNow(p),
              shown(),
              planeSnapshot(),
              'foot'
            );
            drawControls();
            redraw();
          }}>${m.graph_construct()}</button>`
        : nothing
    }
    ${turnRows()}
  `;
  };

  const roundPanel = (cut: RoundCut) =>
    cut.panel(
      (kind) => SOLID_KIND_NAMES[kind](),
      shown().length > 0,
      () => {
        drawControls();
        redraw();
      },
      () => pick('select'),
      () => {
        if (
          round !== cut ||
          cut.snapshot !== planeSnapshot() ||
          model.isLocked() ||
          gfx.doc.readonly
        )
          return;
        const kept = cut.kept;
        if (kept) writeForm([kept]);
        else {
          const mark = cut.mark;
          if (!mark || !addMark(mark)) return;
        }
        pick('select');
      }
    );
  const planePanel = (
    guide: PlaneGuide,
    caption?: ReturnType<typeof labelEditor>
  ) =>
    guide.panel(
      () => {
        drawControls();
        redraw();
      },
      () => pick('select'),
      (mark) => {
        if (
          planes !== guide ||
          guide.snapshot !== planeSnapshot() ||
          model.isLocked() ||
          gfx.doc.readonly
        )
          return;
        const next = addMark(mark);
        if (!next) return;
        pick('select');
        if (mark.type !== 'segment') nameAngle(next, mark.id);
      },
      () => {
        picked = null;
        chosen = null;
        newAngle = undefined;
        pointer = null;
      },
      caption
    );

  // Limit the backing store to the viewport even for a very large zoomed card.
  let drawPreview: (() => void) | undefined;
  const previewCard = () => {
    const dialog = document.createElement('dialog');
    const surface = document.createElement('canvas');
    const brush = surface.getContext('2d');
    if (!brush) return;
    preview = dialog;
    dialog.className = 'capy-solid-preview';
    dialog.setAttribute('aria-label', m.drawing_board_solid_preview());
    const zoom = gfx.viewport.zoom;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'capy-editor-done';
    close.textContent = m.action_close();
    close.onclick = () => dialog.close();
    const bar = document.createElement('div');
    bar.append(
      m.drawing_board_solid_preview() + ' · ' + Math.round(zoom * 100) + '%',
      close
    );
    dialog.append(surface, bar);
    root.append(dialog);
    let x = 0,
      y = 0;
    const paint = () => {
      const { width, height } = fitCanvas(surface, brush, dialog);
      const paper = PAPER[theme.theme];
      brush.fillStyle = paper.paper;
      brush.fillRect(0, 0, width, height);
      const [, , w, h] = model.deserializedXYWH;
      brush.translate(width / 2 + x, height / 2 + y);
      brush.scale(zoom, zoom);
      brush.rotate((model.rotate * Math.PI) / 180);
      brush.translate(-w / 2, -h / 2);
      paintSolidCard(brush, model, paper, turned ? turn : model);
    };
    let drag: Vec | undefined;
    surface.onpointerdown = (e) => {
      if (!e.isPrimary) return;
      surface.setPointerCapture(e.pointerId);
      drag = [e.clientX - x, e.clientY - y];
    };
    surface.onpointermove = (e) => {
      if (!drag || !surface.hasPointerCapture(e.pointerId)) return;
      x = e.clientX - drag[0];
      y = e.clientY - drag[1];
      paint();
    };
    surface.onlostpointercapture = () => {
      drag = undefined;
    };
    drawPreview = paint;
    const observer = new ResizeObserver(paint);
    dialog.onclose = () => {
      observer.disconnect();
      dialog.remove();
      drawPreview = undefined;
      preview = undefined;
    };
    dialog.showModal();
    observer.observe(dialog);
  };
  const startDivision = (intersect: boolean) => {
    const p = projection();
    division = new EdgeDivision(
      p,
      figureNow(p),
      shown(),
      planeSnapshot(),
      intersect
    );
    pointer = null;
    drawControls();
    redraw();
  };
  const dividePanel = (current: EdgeDivision) =>
    current.panel(
      () => {
        drawControls();
        redraw();
      },
      () => pick('point'),
      () => {
        if (
          current !== division ||
          current.snapshot !== planeSnapshot() ||
          model.isLocked() ||
          gfx.doc.readonly
        )
          return;
        const mark = current.mark;
        if (mark && addMark(mark)) pick('select');
      }
    );
  const toggleLeader = (id: string) => {
    const mark =
      model.markList.find((m) => m.id === id) ??
      (framed?.id === id ? framed.automatic : undefined);
    if (!mark || (mark.type !== 'point' && mark.type !== 'name')) return;
    const next = { ...mark };
    if (next.leader) delete next.leader;
    else next.leader = true;
    saveLabel(next);
  };
  const resetLabel = (id: string) => {
    const mark = model.markList.find((m) => m.id === id);
    if (!mark?.labelOffset) return;
    const next = { ...mark };
    delete next.labelOffset;
    saveLabel(next);
  };
  const saveLabel = (next: SolidMark | PlacedMark) => {
    const { id } = next;
    const corner = selectedCorner;
    const automatic =
      corner &&
      next.type === 'name' &&
      !next.size &&
      !next.leader &&
      !next.labelOffset &&
      solidOf(model.form).corners.some(
        ({ ref, letter }) =>
          ref.part === corner.part &&
          ref.corner === corner.corner &&
          letter === next.text
      );
    if (automatic) writeMarks(withoutMark(model.markList, id));
    else addMark(next);
    drawControls();
    redraw();
  };
  const drawControls = () => {
    root.dataset.tool = tool;
    const part = surface();

    if (reshape && part) {
      render(shapeControls(reshape, part), controls);
      return;
    }
    const marks = shown();
    const solid = withSegments(solidOf(model.form), marks);
    const hasSegments = !!solid.segments?.size;
    const undefinedIds = undefinedMarks(model.form, model.markList);
    const segment = chosen
      ? model.markList.find((mark) => mark.id === chosen)
      : undefined;
    if (tool === 'angle' && !planes) {
      const p = projection();
      planes = new PlaneGuide(
        p,
        figureNow(p),
        shown(),
        planeSnapshot(),
        'angle'
      );
    }
    const caption =
      segment &&
      (segment.type === 'angle' ||
        segment.type === 'planeAngle' ||
        segment.type === 'faceAngle' ||
        segment.type === 'lineFace' ||
        segment.type === 'text')
        ? captionRows(segment)
        : undefined;
    const current =
      tool === 'segment'
        ? pen
        : segment && segment.type === 'segment'
          ? segment
          : null;
    render(
      html`${
        division
          ? dividePanel(division)
          : round
            ? roundPanel(round)
            : planes
              ? planePanel(planes, caption)
              : html`<div class="capy-solid-panel">
          ${
            undefinedIds.size
              ? html`<div class="capy-reshape-hint" role="status" data-blocked>${m.drawing_board_solid_undefined()}</div>
          <button class="capy-solid-add-button" type="button" @click=${() => writeMarks(model.markList.filter(({ id }) => !undefinedIds.has(id)))}>${m.drawing_board_solid_remove_undefined()}</button>`
              : nothing
          }
          ${
            tool === 'point'
              ? html`
            ${hasSegments || solid.markable.size ? html`<button class="capy-solid-add-button" type="button" @click=${() => startDivision(false)}>${hasSegments ? m.drawing_board_solid_divide_lines() : m.drawing_board_divide()}</button>` : nothing}
            ${hasSegments ? html`<button class="capy-solid-add-button" type="button" @click=${() => startDivision(true)}>${m.drawing_board_solid_intersection()}</button>` : nothing}
          `
              : nothing
          }
          ${caption ?? (current ? segmentRows(current) : tool === 'label' ? labelRows() : segment && segment.type === 'length' ? dimensionRows(segment) : formRows(model.form))}
          ${segment && segment.type === 'segment' ? segmentDimension(segment.id) : nothing}
          ${
            tool === 'label' || caption
              ? nothing
              : html`<label>
            <span>${m.drawing_board_solid_hidden_edges()}</span>
            ${selectField({
              ariaLabel: m.drawing_board_solid_hidden_edges(),
              onChange: (value) => setLook(value as HiddenEdges),
              options: HIDDEN_EDGES.map((look) => ({
                label: HIDDEN_EDGE_NAMES[look](),
                value: look,
              })),
              value: model.hiddenEdges,
            })}
          </label>`
          }
        </div>`
      }
        <div class="capy-solid-label-actions">
          ${!chosen && !typing && !division && !round && !planes && !picked ? html`<button type="button" @click=${previewCard}>${m.drawing_board_solid_preview()}</button>` : nothing}
          ${
            chosen &&
            (
              segment?.type === 'name' ||
                segment?.type === 'point' ||
                (!segment && selectedCorner)
            )
              ? html`<button type="button" aria-pressed=${String(!!segment?.leader)} @click=${() => {
                  if (chosen) toggleLeader(chosen);
                }}>${m.graph_mark_leader()}</button>`
              : nothing
          }
          ${segment?.labelOffset ? html`<button type="button" @click=${() => resetLabel(segment.id)}>${m.drawing_board_reset_label_position()}</button>` : nothing}
        </div>
        ${
          typing
            ? html`<input
                aria-label=${m.drawing_board_chart_label()}
                class="capy-chart-label"
                placeholder=${typing.text ? nothing : m.drawing_board_label_here()}
                maxlength=${SOLID_TEXT_MAX}
                style="left:${typing.at[0]}px;top:${typing.at[1]}px;font:${typing.font}"
                type="text"
                .value=${typing.text}
                @blur=${(event: FocusEvent) =>
                  commitTyping(event.target as HTMLInputElement)}
                @keydown=${(event: KeyboardEvent) => {
                  if (event.key === 'Enter')
                    (event.target as HTMLInputElement).blur();
                }}
              />`
            : nothing
        }
        <div class="capy-plane-tools">
          <div class="capy-plane-row capy-solid-row">
            ${TOOLS.map(
              ({ icon, id, key, label }) =>
                html`<button
                  aria-label=${label()}
                  aria-pressed=${tool === id}
                  type="button"
                  @click=${() => pick(id)}
                >
                  ${unsafeSVG(mathsIcon(icon))} ${toolTip(label(), key)}
                </button>`
            )}
            <span class="capy-solid-views">
              <span class="capy-solid-divider"></span>
              ${viewButtons(() => {
                view.reset();
                return DEFAULT_TURN;
              }, setTurn)}
            </span>
          </div>
        </div>`,
      controls
    );
  };
  drawControls();
  const resizes = new ResizeObserver(redraw);
  resizes.observe(root);
  draw();
}

setSolidEditor(openSolidEditor);

/**
 * Look around (Epo 2026-12-05, K1): a locked solid, or one on a board that takes
 * no edits, turned in a viewer with no tools: a drag turns it, Reset goes back to
 * its stored turn, Front, Side and Top set the view, Done closes it. Nothing is
 * written, so the board, the marking image and thumbnails keep the stored turn.
 */
function openLookAround(gfx: GfxController, model: SolidElementModel) {
  const board = gfx.std.host.closest<HTMLElement>('.capy-board');
  if (!board || board.hasAttribute('data-editor-open')) return;
  const root = document.createElement('div');
  root.className = 'capy-plane-editor capy-solid-editor';
  root.dataset.tool = 'select';
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-label', m.drawing_board_solid_look_around());
  const controls = document.createElement('div');
  root.append(canvas, controls);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  gfx.selection.clear();
  board.setAttribute('data-editor-open', '');
  board.append(root);
  const theme = gfx.std.get(ThemeProvider);
  const stored = () => settledTurn(model);
  const view = new SolidView();
  let turn = stored();
  let frame = 0;

  const draw = () => {
    frame = 0;
    const { height, width } = fitCanvas(canvas, ctx, root);
    const paper = PAPER[theme.theme];
    ctx.fillStyle = paper.paper;
    ctx.fillRect(0, 0, width, height);
    const room = roomOf(
      root,
      null,
      controls.querySelector('.capy-plane-tools')
    );
    paintFigure(
      ctx,
      whileTurning(
        root,
        figureOf(
          project(model.form, turn, view.frame(room, PAD), 'ball', 0),
          model.hiddenEdges,
          model.markList
        )
      ),
      solidInk(paper)
    );
  };
  const redraw = () => {
    frame ||= requestAnimationFrame(draw);
  };
  const setTurn = (next: Turn) => {
    turn = settledTurn(next);
    redraw();
  };
  turnByDrag(canvas, root, {
    redraw,
    turn: () => turn,
    turned: setTurn,
    zoom: (factor, from, to) => {
      view.change(
        roomOf(root, null, controls.querySelector('.capy-plane-tools')),
        factor,
        from,
        to
      );
      redraw();
    },
  });

  // The board's shortcuts stop here; Escape leaves.
  const onKey = (event: KeyboardEvent) => {
    const { target } = event;
    if (
      target instanceof Element &&
      target !== document.body &&
      !root.contains(target)
    )
      return;
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  };
  window.addEventListener('keydown', onKey, true);
  const updates = gfx.surface?.elementUpdated.subscribe(({ id }) => {
    if (id === model.id) redraw();
  });
  const removed = gfx.surface?.elementRemoved.subscribe(({ id }) => {
    if (id === model.id) close();
  });
  const unwatchTheme = theme.theme$.subscribe(redraw);
  const resizes = new ResizeObserver(redraw);
  resizes.observe(root);
  let open = true;
  const close = () => {
    if (!open) return;
    open = false;
    cancelAnimationFrame(frame);
    window.removeEventListener('keydown', onKey, true);
    updates?.unsubscribe();
    removed?.unsubscribe();
    unwatchTheme();
    resizes.disconnect();
    unhold();
    render(nothing, controls);
    root.remove();
    board.removeAttribute('data-editor-open');
  };
  const unhold = holdBoardViewer(gfx, close);

  render(
    html`<div class="capy-solid-caption">
        ${m.drawing_board_solid_drag_to_turn()}
      </div>
      <div class="capy-editor-top">
        <button class="capy-editor-done" type="button" @click=${close}>
          ${m.drawing_board_done()}
        </button>
      </div>
      <div class="capy-plane-tools">
        <div class="capy-plane-row capy-solid-row">
          ${viewButtons(() => {
            view.reset();
            return stored();
          }, setTurn)}
        </div>
      </div>`,
    controls
  );
  draw();
}

/** How far a finger may move and still tap. */
const TAP_SLOP = 8;

/**
 * The Look around button (Epo 2026-12-05, K1): over a solid the board shows but
 * won't edit (locked, as a question's parts are on a student's copy, or on a
 * board that takes no edits: a viewer's, a teacher reading an answer), it sits at
 * the card's top right and opens `openLookAround`. A mouse or pen shows it by
 * hovering (under Select on a board that takes edits, so a pen stroke over the
 * card is never in its way); a finger by a tap. Returns its removal.
 */
export function watchLookAround(gfx: GfxController, board: HTMLElement) {
  const bar = document.createElement('div');
  bar.className = 'capy-solid-look';
  bar.hidden = true;
  render(
    html`<button
      type="button"
      @click=${() => {
        const model = shown;
        hide();
        if (model) openLookAround(gfx, model);
      }}
    >
      ${hugeIcon(RefreshIcon)} ${m.drawing_board_solid_look_around()}
    </button>`,
    bar
  );
  board.append(bar);

  let shown: SolidElementModel | null = null;
  const lookable = (model: unknown): model is SolidElementModel =>
    model instanceof SolidElementModel &&
    (gfx.doc.readonly ||
      (model.isLocked() &&
        gfx.tool.currentToolName$.peek() === DefaultTool.toolName));
  const solidAt = (clientX: number, clientY: number) => {
    // A hit test only where a solid could be looked around: none on most
    // boards, none under another tool, none past an open editor.
    if (
      board.hasAttribute('data-editor-open') ||
      !gfx.surface?.getElementsByType('solid').length ||
      !(
        gfx.doc.readonly ||
        gfx.tool.currentToolName$.peek() === DefaultTool.toolName
      )
    )
      return null;
    const [x, y] = gfx.viewport.toModelCoordFromClientCoord([clientX, clientY]);
    return gfx.getElementByPoint(x, y, { all: true }).find(lookable) ?? null;
  };
  const place = () => {
    if (!shown) return;
    const bound = shown.elementBound;
    const [right, top] = gfx.viewport.toViewCoord(bound.x + bound.w, bound.y);
    bar.style.left = `${right}px`;
    bar.style.top = `${top}px`;
  };
  const show = (model: SolidElementModel) => {
    if (board.hasAttribute('data-editor-open')) return;
    shown = model;
    place();
    bar.hidden = false;
  };
  const hide = () => {
    shown = null;
    bar.hidden = true;
  };
  const onMove = (event: PointerEvent) => {
    if (event.pointerType === 'touch' || bar.contains(event.target as Node))
      return;
    const found = !event.buttons && solidAt(event.clientX, event.clientY);
    if (found) show(found);
    else hide();
  };
  let pressed: Vec | null = null;
  const onDown = (event: PointerEvent) => {
    pressed =
      event.pointerType === 'touch' ? [event.clientX, event.clientY] : null;
  };
  const onUp = (event: PointerEvent) => {
    if (!pressed || bar.contains(event.target as Node)) return;
    const tapped =
      Math.hypot(event.clientX - pressed[0], event.clientY - pressed[1]) <=
      TAP_SLOP;
    pressed = null;
    const found = tapped && solidAt(event.clientX, event.clientY);
    if (found) show(found);
    else hide();
  };
  // Caught on the way down, a leave is every inner element's too: only the
  // board's own counts. A finger leaves as it lifts, so a tap's button stays
  // until the next tap.
  const onLeave = (event: PointerEvent) => {
    if (event.target === board && event.pointerType !== 'touch') hide();
  };
  const listeners = [
    ['pointermove', onMove],
    ['pointerdown', onDown],
    ['pointerup', onUp],
    ['pointerleave', onLeave],
  ] as const;
  for (const [type, listener] of listeners)
    board.addEventListener(type, listener, { capture: true, passive: true });
  const panned = gfx.viewport.viewportUpdated.subscribe(place);
  const updated = gfx.surface?.elementUpdated.subscribe(({ id }) => {
    if (id === shown?.id) place();
  });
  const removed = gfx.surface?.elementRemoved.subscribe(({ id }) => {
    if (id === shown?.id) hide();
  });
  return () => {
    for (const [type, listener] of listeners)
      board.removeEventListener(type, listener, { capture: true });
    panned.unsubscribe();
    updated?.unsubscribe();
    removed?.unsubscribe();
    render(nothing, bar);
    bar.remove();
  };
}
