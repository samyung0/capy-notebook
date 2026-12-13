import type { GfxController } from '@blocksuite/affine/std/gfx';
import type { GraphElement } from '@/features/graph/model';
import {
  type PlaneOpener,
  planePaper,
  planeY,
  viewOfPlane,
} from '@/features/graph/planeEditing';
import { bboxOf } from '@/features/graph/view';
import type {
  BoundFigure,
  FigureBinding,
} from '@/features/questions/figureBinding';
import { boardEditorSession } from './boardEditorShell';
import {
  fitCard,
  fitView,
  type PlaneElementModel,
  setPlaneEditor,
  setPlaneScale,
} from './boardPlane';
import { boardKindOf, serverDrawnBoard } from './boardTools';

const openers = new WeakMap<
  GfxController,
  { measures: boolean; open: PlaneOpener }
>();

/** The page's graph editor for this board, and whether it measures sizes: a
 * shape's marks open there too (Epo 2026-12-06, N1). */
export const planeOpenerOf = (gfx: GfxController) => openers.get(gfx) ?? null;

/** Where this board's planes open: the page that mounted it shows the graph
 * editor (`GraphEditor`, the notes' and quizzes' own), offering measured sizes
 * unless the board is a student's answer (Epo 2026-12-05, L1). */
export function setPlaneOpener(
  gfx: GfxController,
  open: PlaneOpener,
  measures: boolean
) {
  openers.set(gfx, { measures, open });
}

/**
 * The plane's elements and paper as a figure the graph editor edits (Epo
 * 2026-11-17: one editor everywhere): what one task writes is one undo step,
 * so a row typed, a point dragged or a construction erased with what stands on
 * it undoes at once. It has no size, view, title or description to set.
 */
function planeBinding(
  gfx: GfxController,
  model: PlaneElementModel,
  write: (change: () => void, join?: boolean) => void
): FigureBinding {
  let seen: {
    list: GraphElement[];
    paper: ReturnType<typeof planePaper>;
  } | null = null;
  let figure: BoundFigure | null = null;
  /** The element a row being typed in last wrote. */
  let typed: string | null = null;
  const list = () => model.elementList;
  const writeList = (next: GraphElement[], join = false) =>
    write(() => model.writeList(next), join);
  /** A row typed into writes as it reads; its writes are one step, as the
   * plane's rows were written once on Enter or leaving (Epo 2026-11-13). */
  const typing = () => {
    const field = document.activeElement;
    return (
      field instanceof HTMLInputElement || field?.localName === 'math-field'
    );
  };
  const none = (what: string) => () => {
    throw new Error(`A canvas plane has no ${what}`);
  };
  return {
    addChartItem: none('chart'),
    deleteElement: (id) =>
      writeList(list().filter((element) => element.id !== id)),
    read: () => {
      if (!gfx.getElementById(model.id)) return null;
      const paper = planePaper(model);
      const elements = list();
      if (
        !figure ||
        seen?.list !== elements ||
        seen.paper.polar !== paper.polar ||
        seen.paper.grid !== paper.grid ||
        seen.paper.hideXAxis !== paper.hideXAxis ||
        seen.paper.hideYAxis !== paper.hideYAxis ||
        seen.paper.hideNumbers !== paper.hideNumbers
      ) {
        seen = { list: elements, paper };
        const [, , width, height] = model.deserializedXYWH;
        figure = {
          block: {
            board: {
              ...paper,
              bbox: bboxOf(viewOfPlane(model), width, height),
            },
            elements,
            height,
            type: 'graph',
            width,
          },
          labels: [],
          series: [],
        };
      }
      return figure;
    },
    remove: none('removal'),
    removeChartItem: none('chart'),
    setBoard: (field, value) => {
      write(() => {
        if (field === 'grid') model.hideGrid = !value;
        else if (field === 'polar') model.polar = Boolean(value);
        else if (field === 'hideXAxis') model.hideXAxis = Boolean(value);
        else if (field === 'hideYAxis') model.hideYAxis = Boolean(value);
        else if (field === 'hideNumbers') model.hideNumbers = Boolean(value);
        else throw new Error(`A canvas plane has no ${field}`);
      });
    },
    setChartCell: none('chart'),
    setChartName: none('chart'),
    setElement: (element, join = false) => {
      const now = list();
      const at = now.findIndex((each) => each.id === element.id);
      const joined = join || (typing() && typed === element.id);
      typed = typing() ? element.id : null;
      writeList(
        at < 0
          ? [...now, element]
          : now.map((each, i) => (i === at ? element : each)),
        joined
      );
    },
    setFields: none('fields'),
    subscribe: (listener) => {
      const updates = gfx.surface?.elementUpdated.subscribe(({ id }) => {
        if (id === model.id) listener();
      });
      const removed = gfx.surface?.elementRemoved.subscribe(({ id }) => {
        if (id === model.id) listener();
      });
      return () => {
        updates?.unsubscribe();
        removed?.unsubscribe();
      };
    },
  };
}

/** Opens a plane card in the page's graph editor. Leaving writes the camera
 * outside the undo history, as where the student looks, and a card that fits
 * its marks takes their size. */
function openPlaneEditor(gfx: GfxController, model: PlaneElementModel) {
  const opener = openers.get(gfx);
  if (!opener) throw new Error('This board has no page to edit its planes on');
  let dismiss = () => undefined as void;
  // The page's editor goes here, over the board, as the plane's always did;
  // its keys stop on their way out to the board's shortcuts.
  const root = document.createElement('div');
  root.className = 'capy-graph-editor';
  root.addEventListener('keydown', (event) => event.stopPropagation());
  const session = boardEditorSession(
    gfx,
    model.id,
    () => root.remove(),
    () => dismiss()
  );
  if (!session) return;
  session.board.append(root);
  const [, , width, height] = model.deserializedXYWH;
  let closed = false;
  dismiss = opener.open({
    binding: planeBinding(gfx, model, session.write),
    camera: {
      centre: [
        model.x0 + width / 2 / model.ppu,
        model.y0 - height / 2 / planeY(model),
      ],
      ppu: model.ppu,
      ppuY: planeY(model),
    },
    close: ({ centre: [x, y], ppu, ppuY = ppu }) => {
      if (closed) return;
      closed = true;
      if (!gfx.getElementById(model.id)) {
        session.close();
        return;
      }
      const [, , w, h] = model.deserializedXYWH;
      gfx.doc.withoutTransact(() => {
        setPlaneScale(model, ppu, ppuY);
        model.x0 = x - w / 2 / ppu;
        model.y0 = y + h / 2 / planeY(model);
      });
      // Fit to size sizes the card; Custom size frames the plane in it.
      if (model.fit) fitCard(model);
      else fitView(model);
      session.close();
    },
    drawn: serverDrawnBoard(gfx.std),
    history: session.history,
    list: boardKindOf(gfx.std) === 'workspace',
    measures: opener.measures,
    root,
  });
}

setPlaneEditor(openPlaneEditor);
