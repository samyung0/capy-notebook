import { DefaultTool } from '@blocksuite/affine/blocks/surface';
import { ThemeProvider } from '@blocksuite/affine/shared/services';
import type { GfxController } from '@blocksuite/affine/std/gfx';
import { RefreshIcon } from '@hugeicons/core-free-icons';
import { html, nothing, render } from 'lit';
import { live } from 'lit/directives/live.js';
import { unsafeSVG } from 'lit/directives/unsafe-svg.js';
import { userToast } from '@/components/ui/userToast';
import {
  type Box,
  DEFAULT_TURN,
  edgeLength,
  type Figure,
  type FigureMark,
  figureOf,
  HIDDEN_EDGES,
  type HiddenEdges,
  isSolidForm,
  lengthLabelAt,
  markableEdges,
  NEW_FORMS,
  namedPoints,
  nameId,
  type PointRef,
  type Projection,
  project,
  SIZE_KEYS,
  SIZE_STEP,
  type SizeKey,
  SOLID_KINDS,
  SOLID_MARKS_MAX,
  SOLID_SIZE_MAX,
  SOLID_SIZE_MIN,
  SOLID_TEXT_MAX,
  type SolidKind,
  type SolidMark,
  settledTurn,
  sizeOf,
  TURN_PER_PIXEL,
  type Turn,
  type Vec,
  VIEWS,
} from '@/features/solid/figure';
import { FONT, paintFigure } from '@/features/solid/paint';
import { m } from '@/i18n';
import { PAPER } from './boardData';
import { holdBoardViewer, openBoardEditor, toolTip } from './boardEditorShell';
import {
  HIDDEN_EDGE_NAMES,
  SOLID_KIND_NAMES,
  SolidElementModel,
  setSolidEditor,
  solidInk,
} from './boardSolid';
import { hugeIcon, mathsIcon } from './boardTools';

type Tool = 'select' | 'segment' | 'angle' | 'label' | 'erase';

/** How far a press goes before it turns the solid rather than clicks. */
const PIXELS_TO_DRAG = 4;
/** How near a corner or an edge's middle a click lands on it. */
const SNAP = 16;
/** How near a line, an arc or an edge a click picks it. */
const NEAR = 8;
/** Room the editor leaves round the solid for names and lengths. */
const PAD = 44;
const BLUE = '#1e96eb';

const SIZE_NAMES: Record<SolidKind, Partial<Record<SizeKey, () => string>>> = {
  cone: { h: m.drawing_board_solid_height, r: m.drawing_board_solid_radius },
  cube: { a: m.drawing_board_solid_side },
  cuboid: {
    d: m.drawing_board_solid_depth,
    h: m.drawing_board_solid_height,
    w: m.drawing_board_solid_width,
  },
  cylinder: {
    h: m.drawing_board_solid_height,
    r: m.drawing_board_solid_radius,
  },
  prism: {
    h: m.drawing_board_solid_height,
    l: m.drawing_board_solid_length,
    w: m.drawing_board_solid_base,
  },
  pyramid: { h: m.drawing_board_solid_height, w: m.drawing_board_solid_base },
  sphere: { r: m.drawing_board_solid_radius },
};

/** With their keys, shown in their tooltips. */
const TOOLS: { icon: string; id: Tool; key: string; label: () => string }[] = [
  {
    icon: 'select',
    id: 'select',
    key: 'V',
    label: m.drawing_board_solid_select,
  },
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

const middle = ([ax, ay]: Vec, [bx, by]: Vec): Vec => [
  (ax + bx) / 2,
  (ay + by) / 2,
];
/** A pixel's distance from a line between two. */
function offLine([x, y]: Vec, [ax, ay]: Vec, [bx, by]: Vec) {
  const [dx, dy] = [bx - ax, by - ay];
  const t = Math.max(
    0,
    Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1))
  );
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}
const offPolyline = (at: Vec, line: Vec[]) =>
  Math.min(...line.slice(1).map((to, i) => offLine(at, line[i], to)));
const samePoint = (a: PointRef, b: PointRef) =>
  typeof a === 'number' || typeof b === 'number'
    ? a === b
    : (a[0] === b[0] && a[1] === b[1]) || (a[0] === b[1] && a[1] === b[0]);
/** `list` with `mark` in place of the one with its id, or added at the end;
 * null when that passes the cap, which is said as a full plane says it. */
/** The marks with `mark` in place or added, or null past its kind's cap. */
const withMark = (list: SolidMark[], mark: SolidMark) => {
  if (list.some(({ id }) => id === mark.id))
    return list.map((one) => (one.id === mark.id ? mark : one));
  if (list.filter(({ kind }) => kind === mark.kind).length < SOLID_MARKS_MAX)
    return [...list, mark];
  userToast({
    title: m.drawing_board_solid_marks_max({ max: SOLID_MARKS_MAX }),
    variant: 'error',
  });
  return null;
};
const withoutMark = (list: SolidMark[], id: string) =>
  list.filter((one) => one.id !== id);

/** A size as its field shows it: whole, or to the half its step gives. */
const shownLength = (value: number) => String(Number(value.toFixed(2)));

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

/** A press that moves turns the solid, half a degree a pixel, as Desmos 3D and
 * GeoGebra's 3D view do; one that doesn't is a click. Turning writes nothing. */
function turnByDrag(
  canvas: HTMLCanvasElement,
  root: HTMLElement,
  hooks: {
    click?: (at: Vec) => void;
    hover?: (at: Vec | null) => void;
    turn: () => Turn;
    turned: (turn: Turn) => void;
  }
) {
  const local = (event: PointerEvent): Vec => {
    const rect = root.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  };
  let press: { at: Vec; id: number; moved: boolean; turn: Turn } | null = null;
  canvas.addEventListener('pointerdown', (event) => {
    if (event.button || press) return;
    canvas.setPointerCapture(event.pointerId);
    press = {
      at: local(event),
      id: event.pointerId,
      moved: false,
      turn: hooks.turn(),
    };
  });
  canvas.addEventListener('pointermove', (event) => {
    const at = local(event);
    if (press?.id !== event.pointerId) {
      if (event.pointerType !== 'touch') hooks.hover?.(at);
      return;
    }
    const [dx, dy] = [at[0] - press.at[0], at[1] - press.at[1]];
    if (!press.moved && Math.hypot(dx, dy) < PIXELS_TO_DRAG) return;
    press.moved = true;
    root.toggleAttribute('data-turning', true);
    hooks.turned(
      settledTurn({
        pitch: press.turn.pitch + dy * TURN_PER_PIXEL,
        yaw: press.turn.yaw + dx * TURN_PER_PIXEL,
      })
    );
  });
  const end = (event: PointerEvent, click: boolean) => {
    if (press?.id !== event.pointerId) return;
    const { at, moved } = press;
    press = null;
    root.removeAttribute('data-turning');
    if (click && !moved) hooks.click?.(at);
  };
  canvas.addEventListener('pointerup', (event) => end(event, true));
  canvas.addEventListener('pointercancel', (event) => end(event, false));
  canvas.addEventListener('pointerleave', () => hooks.hover?.(null));
}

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

/**
 * A solid full screen (Epo 2026-12-05, R1): a drag on the paper turns it, as
 * Reset, Front, Side and Top do, none of it an undo step (as a plane's view
 * isn't); leaving writes the turn. The panel sets its kind, sizes and hidden
 * edges; Segment joins two corners or edges' middles, Angle marks three corners,
 * Label puts a length on an edge, a click on a name renames it, and Erase takes
 * an added mark away. Each change is one undo step, written at once onto the
 * marks as they are then (a peer's merged in).
 */
function openSolidEditor(gfx: GfxController, model: SolidElementModel) {
  let frame = 0;
  let tool: Tool = 'select';
  let turn = settledTurn({ pitch: model.pitch, yaw: model.yaw });
  /** Whether it was turned here: only then does leaving write the turn. */
  let turned = false;
  /** A segment's or angle's points picked so far. */
  let picked: PointRef[] = [];
  let pickedKind = model.form.kind;
  /** The added mark Select picked, by id: Delete removes it. */
  let chosen: string | null = null;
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
  /** The marks made on its kind as it is now. */
  const shown = () =>
    model.markList.filter(({ kind }) => kind === model.form.kind);

  const shell = openBoardEditor(gfx, model.id, {
    // The marks in view: other kinds' stay for a change back.
    clear: {
      empty: () => !shown().length,
      run: () => {
        typing = null;
        picked = [];
        chosen = null;
        writeMarks(
          model.markList.filter(({ kind }) => kind !== model.form.kind)
        );
        drawControls();
      },
    },
    onDelete: () => {
      if (!chosen) return false;
      writeMarks(withoutMark(model.markList, chosen));
      chosen = null;
      return true;
    },
    onEscape: () => {
      if (typing) {
        typing = null;
        drawControls();
      } else if (picked.length) picked = [];
      else if (chosen) chosen = null;
      else return false;
      redraw();
      return true;
    },
    onLeave: () => {
      cancelAnimationFrame(frame);
      resizes.disconnect();
      removed?.unsubscribe();
      // Where it was left, outside the undo history, as a plane's view; not
      // turned here, a peer's turn stays.
      if (
        turned &&
        gfx.getElementById(model.id) &&
        (turn.yaw !== model.yaw || turn.pitch !== model.pitch)
      )
        gfx.doc.withoutTransact(() => {
          model.yaw = turn.yaw;
          model.pitch = turn.pitch;
        });
    },
    onShortcut: (key) => {
      const found = TOOLS.find((each) => each.key === key);
      if (found) pick(found.id);
      return !!found;
    },
    onUpdate: () => {
      // Undo or a peer changed the kind: the corners half picked, the mark
      // chosen and a name or label being typed are another solid's.
      if (model.form.kind !== pickedKind) {
        pickedKind = model.form.kind;
        picked = [];
        chosen = null;
        typing = null;
      }
      drawControls();
      redraw();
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
  const projection = (): Projection =>
    project(
      model.form,
      turn,
      roomOf(
        root,
        controls.querySelector('.capy-solid-panel'),
        controls.querySelector('.capy-plane-tools')
      ),
      'ball',
      PAD
    );

  // ------------------------------------------------------------ hit tests

  const labelBox = (at: Vec, text: string, font: string) => {
    ctx.save();
    ctx.font = font;
    const w = ctx.measureText(text).width + 8;
    ctx.restore();
    return { h: 22, w, x: at[0] - w / 2, y: at[1] - 11 };
  };
  const inBox = ([x, y]: Vec, box: Box) =>
    x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h;
  /** The corner, or with `middles` an edge's middle, nearest a pixel. */
  const spotAt = (p: Projection, at: Vec, middles: boolean) => {
    const spots: { at: Vec; ref: PointRef }[] = [];
    for (let i = 0; i < namedPoints(p); i++)
      spots.push({ at: p.points[i], ref: i });
    if (middles)
      for (const { a, b } of markableEdges(p))
        spots.push({ at: middle(p.points[a], p.points[b]), ref: [a, b] });
    let best: (typeof spots)[number] | null = null;
    let nearest = SNAP;
    for (const spot of spots) {
      const off = Math.hypot(spot.at[0] - at[0], spot.at[1] - at[1]);
      if (off <= nearest) {
        best = spot;
        nearest = off;
      }
    }
    return best;
  };
  const edgeAt = (p: Projection, at: Vec) => {
    let best: [number, number] | null = null;
    let nearest = NEAR;
    for (const { a, b } of markableEdges(p)) {
      const off = offLine(at, p.points[a], p.points[b]);
      if (off <= nearest) {
        best = [a, b];
        nearest = off;
      }
    }
    return best;
  };
  const labelFont = ({ type }: FigureMark) =>
    type === 'angle' ? FONT.angle : FONT.length;
  /** The added mark under a pixel: its line, arc or label. */
  const markAt = (figure: Figure, at: Vec) =>
    figure.marks.find(
      (mark) =>
        (mark.line && offPolyline(at, mark.line) <= NEAR) ||
        (mark.arc && offPolyline(at, mark.arc) <= NEAR) ||
        (mark.label &&
          inBox(at, labelBox(mark.label.at, mark.label.text, labelFont(mark))))
    ) ?? null;
  const nameAt = (figure: Figure, at: Vec) =>
    figure.names.find(({ at: place, text }) =>
      inBox(at, labelBox(place, text, FONT.name))
    ) ?? null;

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
  /** A corner's name typed: its letter back takes the name away. */
  const rename =
    (kind: SolidKind, corner: number, letter: string) => (text: string) => {
      const marks = model.markList;
      const id = nameId(kind, corner);
      writeMarks(
        text === letter
          ? withoutMark(marks, id)
          : withMark(marks, { at: corner, id, kind, text, type: 'name' })
      );
    };
  /** A label's text typed onto its mark as it reads now: none takes a length
   * away and leaves an angle its arc. */
  const relabel =
    (id: string, join = false) =>
    (text: string) => {
      const marks = model.markList;
      const mark = marks.find((one) => one.id === id);
      if (!mark || !('text' in mark)) return;
      writeMarks(
        !text && mark.type === 'length'
          ? withoutMark(marks, id)
          : withMark(marks, { ...mark, text }),
        join
      );
    };

  // ------------------------------------------------------------ clicks

  const click = (at: Vec) => {
    const p = projection();
    const figure = figureOf(p, model.hiddenEdges, model.markList);
    const marks = model.markList;
    const { kind } = model.form;
    if (tool === 'select' || tool === 'erase') {
      const mark = markAt(figure, at);
      const name = mark ? null : nameAt(figure, at);
      if (tool === 'erase') {
        const nameMark = name && nameId(kind, name.corner);
        if (mark) writeMarks(withoutMark(marks, mark.id));
        else if (nameMark && marks.some(({ id }) => id === nameMark))
          writeMarks(withoutMark(marks, nameMark));
        return;
      }
      chosen = mark?.id ?? null;
      const label = mark?.label;
      if (name)
        openField(
          name.at,
          name.text,
          FONT.name,
          rename(kind, name.corner, p.mesh.names[name.corner])
        );
      else if (
        mark &&
        label &&
        inBox(at, labelBox(label.at, label.text, labelFont(mark)))
      )
        openField(label.at, label.text, labelFont(mark), relabel(mark.id));
      redraw();
      return;
    }
    if (tool === 'label') {
      const edge = edgeAt(p, at);
      if (!edge) return;
      const on = shown().find(
        (one) => one.type === 'length' && samePoint(one.edge, edge)
      );
      const place = lengthLabelAt(p, edge);
      if (on) {
        const label = figure.marks.find(({ id }) => id === on.id)?.label;
        if (label) openField(label.at, label.text, FONT.length, relabel(on.id));
      } else if (place)
        openField(
          place,
          m.drawing_board_solid_length_is({
            length: shownLength(edgeLength(p, edge)),
          }),
          FONT.length,
          (text) => {
            if (text)
              writeMarks(
                withMark(model.markList, {
                  edge,
                  id: crypto.randomUUID(),
                  kind,
                  text,
                  type: 'length',
                })
              );
          },
          true
        );
      return;
    }
    // Segment and Angle: corners (and, for a segment, edges' middles) in turn.
    const spot = spotAt(p, at, tool === 'segment');
    if (!spot) {
      picked = [];
      redraw();
      return;
    }
    if (picked.some((ref) => samePoint(ref, spot.ref))) return;
    picked = [...picked, spot.ref];
    if (tool === 'segment' && picked.length === 2) {
      const [from, to] = picked;
      picked = [];
      const twin = shown().some(
        (one) =>
          one.type === 'segment' &&
          ((samePoint(one.from, from) && samePoint(one.to, to)) ||
            (samePoint(one.from, to) && samePoint(one.to, from)))
      );
      if (!twin)
        writeMarks(
          withMark(marks, {
            from,
            id: crypto.randomUUID(),
            kind,
            to,
            type: 'segment',
          })
        );
    } else if (tool === 'angle' && picked.length === 3) {
      const at = picked as [number, number, number];
      picked = [];
      const id = crypto.randomUUID();
      const next = withMark(marks, { at, id, kind, text: 'θ', type: 'angle' });
      writeMarks(next);
      // Its label typed at once, into the same step.
      const label = next
        ? figureOf(projection(), model.hiddenEdges, next).marks.find(
            (one) => one.id === id
          )?.label
        : null;
      if (label) openField(label.at, 'θ', FONT.angle, relabel(id, true));
    }
    redraw();
  };

  const pick = (id: Tool) => {
    tool = id;
    picked = [];
    chosen = null;
    pointer = null;
    drawControls();
    redraw();
  };
  const setTurn = (next: Turn) => {
    turn = settledTurn(next);
    turned = true;
    redraw();
  };

  turnByDrag(canvas, root, {
    click,
    hover: (at) => {
      pointer = at;
      redraw();
    },
    turn: () => turn,
    turned: setTurn,
  });

  // ------------------------------------------------------------ drawing

  const draw = () => {
    frame = 0;
    const { height, width } = shell.sizeCanvas();
    const paper = PAPER[theme.theme];
    ctx.fillStyle = paper.paper;
    ctx.fillRect(0, 0, width, height);
    const p = projection();
    const figure = figureOf(p, model.hiddenEdges, model.markList);
    paintFigure(ctx, figure, solidInk(paper));
    ctx.save();
    ctx.strokeStyle = BLUE;
    ctx.fillStyle = BLUE;
    ctx.lineCap = 'round';
    // What a click would pick, and what Select picked.
    const lit = new Set<string>();
    if (chosen) lit.add(chosen);
    if (pointer && (tool === 'select' || tool === 'erase')) {
      const hovered = markAt(figure, pointer);
      if (hovered) lit.add(hovered.id);
    }
    ctx.lineWidth = 3;
    for (const mark of figure.marks) {
      if (!lit.has(mark.id)) continue;
      const line = mark.line ?? mark.arc;
      if (line) {
        ctx.beginPath();
        ctx.moveTo(...line[0]);
        for (const point of line.slice(1)) ctx.lineTo(...point);
        ctx.stroke();
      }
      if (mark.label) {
        const box = labelBox(mark.label.at, mark.label.text, labelFont(mark));
        ctx.lineWidth = 1;
        ctx.strokeRect(box.x, box.y, box.w, box.h);
        ctx.lineWidth = 3;
      }
    }
    if (pointer && tool === 'label') {
      const edge = edgeAt(p, pointer);
      if (edge) {
        ctx.beginPath();
        ctx.moveTo(...p.points[edge[0]]);
        ctx.lineTo(...p.points[edge[1]]);
        ctx.stroke();
      }
    }
    if (tool === 'segment' || tool === 'angle') {
      const at = (ref: PointRef) =>
        typeof ref === 'number'
          ? p.points[ref]
          : middle(p.points[ref[0]], p.points[ref[1]]);
      const spot = pointer && spotAt(p, pointer, tool === 'segment');
      ctx.lineWidth = 1.5;
      const chain = picked.map(at);
      const end = spot?.at ?? pointer;
      if (chain.length) {
        ctx.beginPath();
        ctx.moveTo(...chain[0]);
        for (const point of [...chain.slice(1), ...(end ? [end] : [])])
          ctx.lineTo(...point);
        ctx.stroke();
      }
      for (const point of chain) {
        ctx.beginPath();
        ctx.arc(point[0], point[1], 4, 0, Math.PI * 2);
        ctx.fill();
      }
      if (spot) {
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(spot.at[0], spot.at[1], 7, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.restore();
  };
  const redraw = () => {
    frame ||= requestAnimationFrame(draw);
  };

  // ------------------------------------------------------------ the panel

  const setKind = (event: Event) => {
    const kind = (event.target as HTMLSelectElement).value as SolidKind;
    if (kind === model.form.kind) return;
    typing = null;
    picked = [];
    chosen = null;
    // Its marks stay with the old kind, drawn again on a change back.
    shell.write(() => {
      model.form = NEW_FORMS[kind];
    });
  };
  /** A size typed, kept in range; what isn't a number puts the size back. */
  const setSize = (key: SizeKey, field: HTMLInputElement) => {
    const { form } = model;
    const was = sizeOf(form, key);
    const typed = field.value.trim() ? Number(field.value) : Number.NaN;
    const value = Math.max(SOLID_SIZE_MIN, Math.min(SOLID_SIZE_MAX, typed));
    const next = { ...form, [key]: value };
    field.value = shownLength(isSolidForm(next) ? value : (was ?? value));
    if (isSolidForm(next) && value !== was)
      shell.write(() => {
        model.form = next;
      });
  };
  const setLook = (event: Event) => {
    const look = (event.target as HTMLSelectElement).value as HiddenEdges;
    if (look !== model.hiddenEdges)
      shell.write(() => {
        model.hiddenEdges = look;
      });
  };

  const drawControls = () => {
    root.dataset.tool = tool;
    const { form } = model;
    const sizes: readonly SizeKey[] = SIZE_KEYS[form.kind];
    render(
      html`<div class="capy-solid-panel">
          <label>
            <span>${m.drawing_board_solid_kind()}</span>
            <select .value=${live(form.kind)} @change=${setKind}>
              ${SOLID_KINDS.map(
                (kind) =>
                  html`<option value=${kind} ?selected=${kind === form.kind}>
                    ${SOLID_KIND_NAMES[kind]()}
                  </option>`
              )}
            </select>
          </label>
          ${sizes.map(
            (key) =>
              html`<label>
                <span>${SIZE_NAMES[form.kind][key]?.()}</span>
                <input
                  inputmode="decimal"
                  max=${SOLID_SIZE_MAX}
                  min=${SOLID_SIZE_MIN}
                  step=${SIZE_STEP}
                  type="number"
                  .value=${shownLength(sizeOf(form, key) ?? 0)}
                  @change=${(event: Event) =>
                    setSize(key, event.target as HTMLInputElement)}
                  @keydown=${(event: KeyboardEvent) => {
                    if (event.key === 'Enter')
                      (event.target as HTMLInputElement).blur();
                  }}
                />
              </label>`
          )}
          <label>
            <span>${m.drawing_board_solid_hidden_edges()}</span>
            <select .value=${live(model.hiddenEdges)} @change=${setLook}>
              ${HIDDEN_EDGES.map(
                (look) =>
                  html`<option
                    value=${look}
                    ?selected=${look === model.hiddenEdges}
                  >
                    ${HIDDEN_EDGE_NAMES[look]()}
                  </option>`
              )}
            </select>
          </label>
        </div>
        ${
          typing
            ? html`<input
                aria-label=${m.drawing_board_chart_label()}
                class="capy-chart-label"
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
              ${viewButtons(() => DEFAULT_TURN, setTurn)}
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
  const stored = () => settledTurn({ pitch: model.pitch, yaw: model.yaw });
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
      figureOf(
        project(model.form, turn, room, 'ball', PAD),
        model.hiddenEdges,
        model.markList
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
  turnByDrag(canvas, root, { turn: () => turn, turned: setTurn });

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
          ${viewButtons(stored, setTurn)}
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
