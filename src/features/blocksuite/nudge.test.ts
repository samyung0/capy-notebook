import { RootStoreExtension } from '@blocksuite/affine/blocks/root/store';
import type { SurfaceBlockModel } from '@blocksuite/affine/blocks/surface';
import { SurfaceStoreExtension } from '@blocksuite/affine/blocks/surface/store';
import { StoreExtensionManager } from '@blocksuite/affine/ext-loader';
import { ConnectorElementView } from '@blocksuite/affine/gfx/connector';
import { ConnectorStoreExtension } from '@blocksuite/affine/gfx/connector/store';
import { ShapeStoreExtension } from '@blocksuite/affine/gfx/shape/store';
import type { ConnectorElementModel } from '@blocksuite/affine/model';
import { BlockStdScope, type PointerEventState } from '@blocksuite/affine/std';
import {
  GfxControllerIdentifier,
  type GfxModel,
  InteractivityIdentifier,
  InteractivityManager,
  ToolController,
} from '@blocksuite/affine/std/gfx';
import { MemoryBlobSource } from '@blocksuite/affine/sync';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
// BlockSuite's own rest, which its entry doesn't export.
import { NUDGE_REST_MS } from '../../../vendor/blocksuite/framework/std/src/gfx/interactivity/manager';
import { boardFirstState } from './boardFirstState';
import { openRoomStore } from './roomStore';

/* An arrow key's nudge (vendor/blocksuite local change 101; Epo 2026-12-29:
 * drawn as it goes, sent once the input ends and 200 ms after), on
 * BlockSuite's own interactivity manager, element views and connector watcher
 * over a canvas's room. */

const stores = new StoreExtensionManager([
  RootStoreExtension,
  SurfaceStoreExtension,
  ShapeStoreExtension,
  ConnectorStoreExtension,
]);

let page: EventTarget;

beforeEach(() => {
  vi.useFakeTimers();
  page = new EventTarget();
  vi.stubGlobal('window', page);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function board() {
  const { document } = parseHTML('<div></div>');
  vi.stubGlobal('document', document);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, boardFirstState(), 'room');
  const { dispose, store } = openRoomStore({
    awareness: new Awareness(doc),
    blobs: { main: new MemoryBlobSource() },
    doc,
    id: 'cv_1',
    readonly: false,
    storeExtensions: stores.get('store'),
  });
  onTestFinished(dispose);
  const std = new BlockStdScope({
    extensions: [InteractivityManager, ToolController, ConnectorElementView],
    store,
  });
  const gfx = std.get(GfxControllerIdentifier);
  const interactivity = std.get(InteractivityIdentifier);
  gfx.selection.mounted();
  gfx.view.mounted();
  interactivity.mounted();
  onTestFinished(() => interactivity.unmounted());
  const surface = store.getModelsByFlavour(
    'affine:surface'
  )[0] as SurfaceBlockModel;
  const sent: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'room') sent.push(update);
  });
  const shape = (x: number) =>
    surface.addElement({
      shapeType: 'rect',
      type: 'shape',
      xywh: `[${x},0,10,10]`,
    });
  /** What the room's document holds, not what the board shows. */
  const stored = (id: string) =>
    (surface.getElementById(id) as ConnectorElementModel).yMap.get('xywh');
  /** Presses an arrow key on `ids`, moving them `dx` and `dy`. */
  const press = (ids: string[], dx: number, dy: number) => {
    page.dispatchEvent(key('keydown', 'ArrowRight'));
    interactivity.nudge(
      ids.map((id) => surface.getElementById(id) as GfxModel),
      dx,
      dy
    );
  };
  return {
    doc,
    document,
    gfx,
    interactivity,
    press,
    sent,
    shape,
    store,
    stored,
    surface,
  };
}

const key = (type: 'keydown' | 'keyup', name: string) =>
  Object.assign(new Event(type), { key: name });

it('shows a held arrow key as it moves its elements and writes them all as one change, 200 ms after it is let go, one step to undo', () => {
  const b = board();
  const ids = [b.shape(0), b.shape(20), b.shape(40)];
  b.store.captureSync();
  b.sent.length = 0;
  for (let n = 0; n < 5; n++) {
    b.press(ids, 1, 0);
    // The wait before a held key repeats is longer than the rest.
    vi.advanceTimersByTime(NUDGE_REST_MS * 3);
  }
  expect(b.surface.getElementById(ids[1])?.xywh).toBe('[25,0,10,10]');
  expect(b.sent).toEqual([]);

  page.dispatchEvent(key('keyup', 'ArrowRight'));
  vi.advanceTimersByTime(NUDGE_REST_MS - 1);
  expect(b.sent).toEqual([]);
  // A press before the rest is over goes on with the same nudge.
  b.press(ids, 0, 10);
  page.dispatchEvent(key('keyup', 'ArrowDown'));
  vi.advanceTimersByTime(NUDGE_REST_MS);
  expect(b.sent).toHaveLength(1);
  expect(ids.map(b.stored)).toEqual([
    '[5,10,10,10]',
    '[25,10,10,10]',
    '[45,10,10,10]',
  ]);
  b.store.undo();
  expect(ids.map(b.stored)).toEqual([
    '[0,0,10,10]',
    '[20,0,10,10]',
    '[40,0,10,10]',
  ]);
});

// Anything else the person does ends the nudge before it is acted on, so an
// Undo takes the nudge back and leaving the page keeps it. Fails if one of
// them leaves the move on this screen alone.
it.each<[string, (b: ReturnType<typeof board>, ids: string[]) => void]>([
  ['another key', () => page.dispatchEvent(key('keydown', 'z'))],
  [
    'an arrow key with ⌘',
    () =>
      page.dispatchEvent(
        Object.assign(key('keydown', 'ArrowLeft'), { metaKey: true })
      ),
  ],
  ['a press on the page', () => page.dispatchEvent(new Event('pointerdown'))],
  [
    'a change of the selection',
    (b, [id]) => b.gfx.selection.set({ editing: false, elements: [id] }),
  ],
  ['another window in front', () => page.dispatchEvent(new Event('blur'))],
  ['the page closing', () => page.dispatchEvent(new Event('pagehide'))],
  [
    'the page going hidden',
    ({ document }) => {
      const event = document.createEvent('Event');
      event.initEvent('visibilitychange', true, false);
      document.dispatchEvent(event);
    },
  ],
  ['the board saved or closed', (b) => b.interactivity.endNudge('save')],
])('writes a nudge under way at once on %s, and once', (_, act) => {
  const b = board();
  const ids = [b.shape(0), b.shape(20)];
  b.press(ids, 0, 1);
  b.press(ids, 0, 1);
  b.sent.length = 0;
  act(b, ids);
  expect(ids.map(b.stored)).toEqual(['[0,2,10,10]', '[20,2,10,10]']);
  expect(b.sent).toHaveLength(1);
  page.dispatchEvent(key('keyup', 'ArrowDown'));
  vi.advanceTimersByTime(NUDGE_REST_MS);
  expect(b.sent).toHaveLength(1);
});

// A nudge goes through the elements' drags, so a connector's free ends and
// the label of one hanging on a moved shape are held and written as theirs
// are (local changes 80 and 83). Fails if a press writes either.
it("holds a connector's free end and the label of one hanging on a moved shape until the nudge ends", async () => {
  const b = board();
  const [from, to] = [b.shape(0), b.shape(200)];
  const labelled = {
    labelDisplay: true,
    labelOffset: { distance: 0.5 },
    labelXYWH: [0, 0, 20, 10],
    mode: 0,
    text: new Y.Text('feeds'),
    type: 'connector',
  };
  const hanging = b.surface.addElement({
    ...labelled,
    source: { id: from },
    target: { id: to },
  });
  const free = b.surface.addElement({
    ...labelled,
    source: { position: [0, 100] },
    target: { id: to },
    text: new Y.Text('to'),
  });
  await vi.advanceTimersByTimeAsync(0);
  const model = (id: string) =>
    b.surface.getElementById(id) as ConnectorElementModel;
  const place = model(hanging).yMap.get('labelXYWH');
  b.store.captureSync();
  b.sent.length = 0;
  for (let n = 0; n < 5; n++) {
    b.press([from, free], 0, 10);
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(b.sent).toEqual([]);
  // Not the 250 a distance counted from the start would add up to: its box
  // stays with the end bound to a shape that does not move.
  expect(model(free).source.position).toEqual([0, 150]);
  const shown = model(hanging).labelXYWH;
  expect(shown).not.toEqual(place);

  page.dispatchEvent(key('keyup', 'ArrowDown'));
  await vi.advanceTimersByTimeAsync(NUDGE_REST_MS);
  // The elements in one change, and the hanging label beside it.
  expect(b.sent).toHaveLength(2);
  expect(b.stored(from)).toBe('[0,50,10,10]');
  expect(model(free).yMap.get('source')).toEqual({ position: [0, 150] });
  expect(model(free).yMap.get('target')).toEqual({ id: to });
  expect(model(hanging).yMap.get('labelXYWH')).toEqual(shown);
  b.store.undo();
  // The connector watcher works a microtask after a change.
  await vi.advanceTimersByTimeAsync(0);
  expect(b.stored(from)).toBe('[0,0,10,10]');
  expect(model(free).yMap.get('source')).toEqual({ position: [0, 100] });
  expect(model(hanging).yMap.get('labelXYWH')).toEqual(place);
});

// The nudge's end would write what the pointer's drag still keeps this tab's,
// and each later move of the drag would then be sent. Fails if the key takes
// the drag over.
it("leaves a pointer's drag alone, and ends as one starts", () => {
  const b = board();
  const [dragged, still] = [b.shape(0), b.shape(20)];
  const model = b.surface.getElementById(dragged) as GfxModel;
  b.sent.length = 0;
  const drag = { elements: [model], type: 'move' as const };
  b.interactivity.activeInteraction$.value = drag;
  (model as ConnectorElementModel).stash('xywh');
  model.xywh = '[5,5,10,10]';
  b.press([dragged, still], 1, 0);
  page.dispatchEvent(key('keyup', 'ArrowRight'));
  vi.advanceTimersByTime(NUDGE_REST_MS);
  model.xywh = '[6,6,10,10]';
  expect(b.sent).toEqual([]);
  expect(b.interactivity.activeInteraction$.value).toBe(drag);
  b.interactivity.activeInteraction$.value = null;

  // The tool's own, before the drag has an element (a label's, a selection's).
  b.gfx.tool.dragging$.value = true;
  b.press([still], 1, 0);
  expect(b.surface.getElementById(still)?.xywh).toBe('[20,0,10,10]');
  b.gfx.tool.dragging$.value = false;

  // A press on the board, a key, then the pointer moves: the drag starts.
  b.press([still], 1, 0);
  expect(b.sent).toEqual([]);
  b.interactivity.dispatchEvent('dragstart', {
    raw: new Event('pointermove'),
    x: 0,
    y: 0,
  } as unknown as PointerEventState);
  expect(b.stored(still)).toBe('[21,0,10,10]');
});

// Fails if a shape a peer deleted during the nudge stops the others' move, or
// a peer's colour made meanwhile is lost.
it("moves what a peer's delete leaves during the nudge, and keeps a peer's other changes", () => {
  const b = board();
  const [gone, kept] = [b.shape(0), b.shape(20)];
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(b.doc));
  b.press([gone, kept], 1, 0);

  const elements = () => {
    const [surface] = [
      ...peer.getMap<Y.Map<unknown>>('blocks').values(),
    ].filter((block) => block.get('sys:flavour') === 'affine:surface');
    return (surface.get('prop:elements') as Y.Map<unknown>).get(
      'value'
    ) as Y.Map<Y.Map<unknown>>;
  };
  elements().delete(gone);
  elements().get(kept)?.set('fillColor', 'red');
  Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(peer), 'room');

  b.press([kept], 1, 0);
  page.dispatchEvent(key('keyup', 'ArrowRight'));
  vi.advanceTimersByTime(NUDGE_REST_MS);
  expect(b.surface.getElementById(gone)).toBeNull();
  expect(b.stored(kept)).toBe('[22,0,10,10]');
  expect(
    (b.surface.getElementById(kept) as ConnectorElementModel).yMap.get(
      'fillColor'
    )
  ).toBe('red');
});

it('writes nothing of a nudge under way when the room lost, refused or replaced the board', () => {
  const b = board();
  const ids = [b.shape(0), b.shape(20)];
  b.sent.length = 0;
  b.press(ids, 1, 0);
  b.interactivity.endNudge('drop');
  page.dispatchEvent(key('keyup', 'ArrowRight'));
  vi.advanceTimersByTime(NUDGE_REST_MS);
  expect(b.sent).toEqual([]);
});
