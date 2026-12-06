import { RootStoreExtension } from '@blocksuite/affine/blocks/root/store';
import type { SurfaceBlockModel } from '@blocksuite/affine/blocks/surface';
import { SurfaceStoreExtension } from '@blocksuite/affine/blocks/surface/store';
import { StoreExtensionManager } from '@blocksuite/affine/ext-loader';
import { MemoryBlobSource } from '@blocksuite/affine/sync';
import { expect, it } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { keyedElements } from '@/features/graph/keyed';
import { DEFAULT_TURN } from '@/features/solid/figure';
import {
  NEW_PARTS,
  NEW_TOPS,
  nameId,
  newForm,
  SOLID_MARKS_MAX,
  type SolidKind,
  type SolidMark,
} from '@/features/solid/form';
import { toBase64 } from './base64';
import { boardFirstState } from './boardFirstState';
import { keyedMap, withElements } from './boardFixture';
import {
  BoardLoadError,
  checkSavedBoard,
  storedElementFits,
} from './boardLoad';
import { drawBoardPreview } from './boardPreview';
import { SolidElementModel } from './boardSolid';
import { unknownStore } from './boardUnknown';
import { openRoomStore } from './roomStore';

const ITALIC_THETA = /font-style="italic"[^>]*>θ<\/text>/;
const POINT_DOT = /<circle [^>]*fill="#000" stroke="none"\/>/;

/* A solid card (Epo 2026-12-05, B1; 2026-12-06, S1/C1): what BlockSuite writes
 * for one passes the board's rules on both boards, and the saved board's preview
 * draws it. */

const stores = new StoreExtensionManager([
  RootStoreExtension,
  SurfaceStoreExtension,
]);

function tab() {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, boardFirstState(), 'room');
  const { store } = openRoomStore({
    awareness: new Awareness(doc),
    blobs: { main: new MemoryBlobSource() },
    doc,
    id: 'cv_1',
    storeExtensions: [...stores.get('store'), ...unknownStore('workspace')],
  });
  const surface = store.getModelsByFlavour(
    'affine:surface'
  )[0] as SurfaceBlockModel;
  return { store, surface };
}

const corner = (index: number) => ({ corner: index, part: 0 });
const MARKS: SolidMark[] = [
  {
    at: corner(0),
    id: nameId(['cuboid'], corner(0)),
    on: ['cuboid'],
    text: 'P',
    type: 'name',
  },
  {
    at: { face: 1, part: 0, u: 0.5, v: 0.5 },
    id: 'o',
    on: ['cuboid'],
    text: 'O',
    type: 'point',
  },
  { from: corner(0), id: 'ag', on: ['cuboid'], to: corner(6), type: 'segment' },
  {
    at: [corner(6), corner(0), corner(2)],
    id: 'th',
    on: ['cuboid'],
    text: 'θ',
    type: 'angle',
  },
  {
    face: { face: 0, part: 0 },
    id: 'tilt',
    line: [corner(0), corner(6)],
    on: ['cuboid'],
    text: 'φ',
    type: 'lineFace',
  },
  {
    at: { edge: [0, 1], part: 0 },
    id: 'w',
    on: ['cuboid'],
    text: '6 cm',
    type: 'length',
  },
];

it('stores a placed solid and its marks as the board rules take them', () => {
  const { surface } = tab();
  const id = surface.addElement({
    form: newForm('cuboid'),
    hiddenEdges: 'dashed',
    marks: keyedElements<SolidMark>([]),
    pitch: DEFAULT_TURN.pitch,
    type: 'solid',
    xywh: '[0,0,300,250]',
    yaw: DEFAULT_TURN.yaw,
  });
  const solid = surface.getElementById(id) as SolidElementModel;
  expect(solid).toBeInstanceOf(SolidElementModel);
  solid.writeMarks(MARKS);
  expect(solid.markList.map(({ id: mark }) => mark)).toEqual(
    MARKS.map(({ id: mark }) => mark)
  );
  for (const board of ['question', 'workspace'] as const)
    expect(storedElementFits(id, solid.yMap, board)).toBe(true);
});

const savedSolid = (fields: Record<string, unknown> = {}) =>
  withElements({
    form: newForm('cuboid'),
    hiddenEdges: 'dashed',
    marks: keyedMap(MARKS),
    pitch: 24,
    rotate: 0,
    type: 'solid',
    xywh: '[0,600,300,250]',
    yaw: -34,
    ...fields,
  });

it("takes a stack and refuses another kind's sizes, a part its face can't hold, a turn past the pole or a bad mark", () => {
  expect(() => checkSavedBoard(savedSolid(), 'question')).not.toThrow();
  expect(() =>
    checkSavedBoard(
      savedSolid({ form: [NEW_PARTS.cylinder, NEW_TOPS.cone] }),
      'question'
    )
  ).not.toThrow();
  for (const fields of [
    { form: [{ kind: 'cuboid', r: 3 }] },
    { form: [NEW_PARTS.cube, NEW_TOPS.cone] },
    { pitch: 95 },
    { hiddenEdges: 'faint' },
    {
      marks: keyedMap([
        {
          from: corner(0),
          id: 's',
          on: ['cuboid'],
          to: corner(9),
          type: 'segment',
        },
      ]),
    },
    // A mark on a stack that can't stand; a label naming its segment by no id.
    {
      marks: keyedMap([
        {
          from: corner(0),
          id: 's',
          on: ['sphere', 'sphere', 'sphere', 'sphere'],
          to: corner(1),
          type: 'segment',
        },
      ]),
    },
    {
      marks: keyedMap([
        {
          at: { segment: 'a'.repeat(129) },
          id: 'l',
          on: ['cuboid'],
          text: '6 cm',
          type: 'length',
        },
      ]),
    },
  ])
    expect(() => checkSavedBoard(savedSolid(fields), 'question')).toThrow(
      BoardLoadError
    );
});

it('takes up to twice the mark cap on each run of parts the marks were made on', () => {
  const segments = (kind: SolidKind, count: number): SolidMark[] =>
    Array.from({ length: count }, (_, i) => ({
      from: corner(0),
      id: `${kind}-${i}`,
      on: [kind],
      to: corner(1),
      type: 'segment',
    }));
  const full = 2 * SOLID_MARKS_MAX;
  const marks = [...segments('cuboid', full), ...segments('cube', full)];
  expect(() =>
    checkSavedBoard(savedSolid({ marks: keyedMap(marks) }), 'question')
  ).not.toThrow();
  expect(() =>
    checkSavedBoard(
      savedSolid({ marks: keyedMap(segments('cube', full + 1)) }),
      'question'
    )
  ).toThrow(BoardLoadError);
});

it('previews a solid as its card draws it: edges, dashed ones, names, points and marks', () => {
  const svg = drawBoardPreview(
    toBase64(savedSolid()),
    { height: 250, width: 300 },
    'question',
    true
  );
  expect(svg).toContain('stroke-dasharray="6 5"');
  expect(svg).toContain('>P</text>');
  expect(svg).toContain('>O</text>');
  expect(svg).toMatch(POINT_DOT);
  expect(svg).toMatch(ITALIC_THETA);
  expect(svg).toContain('>6 cm</text>');
});
