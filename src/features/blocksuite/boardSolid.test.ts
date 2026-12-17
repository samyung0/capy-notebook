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
  type MarkPart,
  NEW_PARTS,
  NEW_TOPS,
  nameId,
  SOLID_MARKS_KEPT_MAX,
  type SolidForm,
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

/* A solid card (Epo 2026-12-05, B1; 2026-12-06, S1/C1, parts by id): what
 * BlockSuite writes for one passes the board's rules on both boards, and the
 * saved board's preview draws it. */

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

const FORM: SolidForm = [{ ...NEW_PARTS.cuboid, id: 'base' }];
const ON: MarkPart[] = [{ id: 'base', kind: 'cuboid' }];
const corner = (index: number) => ({ corner: index, part: 0 });
const MARKS: SolidMark[] = [
  {
    at: corner(0),
    id: nameId(ON[0], 0),
    on: ON,
    text: 'P',
    type: 'name',
  },
  {
    at: { face: 1, part: 0, u: 0.5, v: 0.5 },
    id: 'o',
    on: ON,
    text: 'O',
    type: 'point',
  },
  {
    from: corner(0),
    id: 'ag',
    on: ON,
    parallel: 2,
    style: 'dotted',
    to: corner(6),
    type: 'segment',
    weight: 3,
  },
  {
    at: [corner(6), corner(0), corner(2)],
    id: 'th',
    on: ON,
    text: 'θ',
    type: 'angle',
  },
  {
    face: { face: 0, part: 0 },
    id: 'tilt',
    line: [corner(0), corner(6)],
    on: ON,
    text: 'φ',
    type: 'lineFace',
  },
  {
    at: { edge: [0, 1], part: 0 },
    id: 'w',
    on: ON,
    text: '6 cm',
    type: 'length',
  },
];

it('stores a placed solid and its marks as the board rules take them', () => {
  const { surface } = tab();
  const id = surface.addElement({
    form: FORM,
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
    form: FORM,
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
      savedSolid({
        form: [
          { ...NEW_PARTS.cylinder, id: 'base' },
          { ...NEW_TOPS.cone, id: 'top' },
        ],
      }),
      'question'
    )
  ).not.toThrow();
  for (const fields of [
    { form: [{ id: 'base', kind: 'cuboid', r: 3 }] },
    { form: [NEW_PARTS.cuboid] },
    {
      form: [
        { ...NEW_PARTS.cube, id: 'base' },
        { ...NEW_TOPS.cone, id: 'top' },
      ],
    },
    { pitch: 95 },
    { depthAngle: 181 },
    { depthScale: 1.1 },
    { depthScale: -0.1 },
    { hiddenEdges: 'faint' },
    {
      marks: keyedMap([
        {
          from: corner(0),
          id: 's',
          on: ON,
          to: corner(9),
          type: 'segment',
        },
      ]),
    },
    // A mark on a part by no id; a label naming its segment by no id.
    {
      marks: keyedMap([
        {
          from: corner(0),
          id: 's',
          on: [{ id: 'a'.repeat(129), kind: 'cuboid' }],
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
          on: ON,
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

it('keeps up to twice the marks a card keeps, whatever parts they name', () => {
  // Each on a part of its own, none of them the card's.
  const segments = (count: number): SolidMark[] =>
    Array.from({ length: count }, (_, i) => ({
      from: corner(0),
      id: `s${i}`,
      on: [{ id: `part${i}`, kind: 'cube' }],
      to: corner(1),
      type: 'segment',
    }));
  const full = 2 * SOLID_MARKS_KEPT_MAX;
  expect(() =>
    checkSavedBoard(savedSolid({ marks: keyedMap(segments(full)) }), 'question')
  ).not.toThrow();
  expect(() =>
    checkSavedBoard(
      savedSolid({ marks: keyedMap(segments(full + 1)) }),
      'question'
    )
  ).toThrow(BoardLoadError);
});

it.each([
  ['triangularPyramid', 3],
  ['rectangularPyramid', 4],
] as const)(
  'round trips a %s with a renamed apex into the preview',
  (kind, apex) => {
    const mark: SolidMark = {
      at: corner(apex),
      id: nameId({ id: 'base', kind }, apex),
      on: [{ id: 'base', kind }],
      text: 'P',
      type: 'name',
    };
    const saved = savedSolid({
      form: [{ ...NEW_PARTS[kind], id: 'base' }],
      marks: keyedMap([mark]),
    });
    const svg = drawBoardPreview(
      toBase64(saved),
      { height: 1200, width: 1920 },
      'question',
      true
    );
    expect(svg).toContain('>P</text>');
    expect(svg).toContain('stroke-dasharray="6 5"');
  }
);

it('previews a solid as its card draws it: edges, dashed ones, names, points and marks', () => {
  const svg = drawBoardPreview(
    toBase64(savedSolid()),
    { height: 1200, width: 1920 },
    'question',
    true
  );
  expect(svg).toContain('stroke-dasharray="6 5"');
  expect(svg).toContain('stroke-width="2.4" stroke-dasharray="1 5"');
  expect(svg).toContain('stroke-width="1.5"');
  expect(svg).toContain('>P</text>');
  expect(svg).toContain('>O</text>');
  expect(svg).toMatch(POINT_DOT);
  expect(svg).toMatch(ITALIC_THETA);
  expect(svg).toContain('>6 cm</text>');
});
