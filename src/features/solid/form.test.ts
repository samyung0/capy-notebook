import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { mergedCap } from '@/api/mergedCap';
import { isId } from '@/features/blocksuite/boardRules';
import {
  type ElementEntry,
  readElements,
  writeElements,
} from '@/features/graph/keyed';
import {
  clearedMarks,
  isSolidMark,
  NEW_PARTS,
  NEW_TOPS,
  nameId,
  type PlacedMark,
  placedMarks,
  restack,
  SOLID_MARKS_KEPT_MAX,
  SOLID_MARKS_MAX,
  type SolidBase,
  type SolidForm,
  type SolidMark,
  type SolidTop,
  storedMark,
} from './form';

/* Marks name the parts they stand on by id (Epo 2026-12-06, "Build both" and
 * "Build all four"): where a place two parts share is stored, what a part
 * changing or coming off leaves, and two people changing parts at once. */

const corner = (part: number, index: number) => ({ corner: index, part });
/** A face's centre, as the editor catches it. */
const centre = (part: number, face: number) => ({ face, part, u: 0.5, v: 0.5 });
/** A place on a face off its centre. */
const spot = (part: number, face: number) => ({ face, part, u: 0.25, v: 0.25 });

const cube = { ...NEW_PARTS.cube, id: 'cube' } as SolidBase;
const cuboid = { ...NEW_TOPS.cuboid, id: 'cuboid' } as SolidTop;
const pyramid = { ...NEW_TOPS.pyramid, id: 'pyramid' } as SolidTop;
const ids = (marks: PlacedMark[]) => marks.map(({ id }) => id);

it('stores a section on its own part when the cone stands on a cylinder', () => {
  const form: SolidForm = [
    { ...NEW_PARTS.cylinder, id: 'base' },
    { ...NEW_TOPS.cone, id: 'top' },
  ];
  const cut: PlacedMark = {
    at: { bearing: -180, part: 1, t: 0.3, tilt: 90 },
    id: 'cut',
    shaded: false,
    type: 'section',
  };
  const saved = storedMark(form, cut);
  expect(saved).toMatchObject({
    at: { ...cut.at, part: 0 },
    on: [{ id: 'top', kind: 'cone' }],
  });
  expect(isSolidMark(saved, isId)).toBe(true);
  expect(placedMarks(form, [saved])).toEqual([cut]);
});

it('accepts bounded free and attached text on one owner, with the existing text limit', () => {
  const label = {
    id: 't',
    on: [{ id: 'a', kind: 'cube' }],
    text: 'base',
    type: 'text',
  };
  const free = { part: 0, x: 0, y: 1 };
  const attached = { ...label, at: { edge: [1, 2], part: 0, t: 0.5 } };
  expect(
    isSolidMark({ ...attached, labelOffset: [-512, 12.5], size: 18 }, isId)
  ).toBe(true);
  for (const labelOffset of [[513, 0], [1], [0, '1'], [0, Number.NaN]])
    expect(isSolidMark({ ...attached, labelOffset }, isId)).toBe(false);
  expect(isSolidMark({ ...label, at: free, labelOffset: [10, 10] }, isId)).toBe(
    false
  );
  for (const size of [8, 24, 96])
    expect(isSolidMark({ ...label, at: free, size }, isId)).toBe(true);
  for (const size of [7, 8.5, 97, '18', null])
    expect(isSolidMark({ ...label, at: free, size }, isId)).toBe(false);
  for (const at of [
    free,
    { edge: [1, 2], part: 0, t: 0.5 },
    { face: 0, part: 0, u: 0.3, v: 0.8 },
  ]) {
    expect(isSolidMark({ ...label, at }, isId)).toBe(true);
  }
  for (const at of [
    { ...free, x: 1.01 },
    { ...free, part: 1 },
    { corner: 2, part: 0 },
    { ...free, y: Number.NaN },
  ]) {
    expect(isSolidMark({ ...label, at }, isId)).toBe(false);
  }
  for (const text of ['', 'a'.repeat(17)])
    expect(isSolidMark({ ...label, at: free, text }, isId)).toBe(false);
});

it('checks measurement kinds against their section and bounds custom text', () => {
  const cut = {
    at: { bearing: 0, part: 0, t: 0.5, tilt: 0 },
    id: 's',
    on: [{ id: 'a', kind: 'cone' }],
    shaded: false,
    type: 'section',
  };
  for (const measure of ['radius', 'diameter', 'distance', 'area', 'slant'])
    expect(isSolidMark({ ...cut, measure, text: 'x cm' }, isId)).toBe(true);
  expect(
    isSolidMark(
      { ...cut, at: { ...cut.at, tilt: 50 }, measure: 'radius' },
      isId
    )
  ).toBe(false);
  expect(
    isSolidMark({ ...cut, measure: 'area', text: 'a'.repeat(17) }, isId)
  ).toBe(false);
  const label = {
    at: [0, 1, 2].map((corner) => ({ corner, part: 0 })),
    base: 0,
    id: 'a',
    measure: 'distance',
    on: [{ id: 'p', kind: 'pyramid' }],
    type: 'sectionLabel',
  };
  expect(isSolidMark(label, isId)).toBe(true);
  expect(isSolidMark({ ...label, base: 6 }, isId)).toBe(false);
});

it('accepts a section strictly inside one round part with bounded angles', () => {
  const at = { bearing: 180, part: 0, t: 0.5, tilt: 0 };
  const cut = {
    at,
    id: 'cut',
    on: [{ id: 'ball', kind: 'sphere' }],
    shaded: true,
    type: 'section',
  };
  for (const kind of ['cylinder', 'cone', 'frustum', 'sphere', 'hemisphere'])
    expect(isSolidMark({ ...cut, on: [{ id: 'a', kind }] }, isId)).toBe(true);
  for (const patch of [
    { t: 0 },
    { t: 1 },
    { t: Number.NaN },
    { tilt: -1 },
    { tilt: 91 },
    { bearing: -181 },
    { bearing: 181 },
    { part: 1 },
    { extra: 1 },
  ])
    expect(isSolidMark({ ...cut, at: { ...at, ...patch } }, isId)).toBe(false);
  for (const patch of [
    { on: [{ id: 'box', kind: 'cuboid' }] },
    { on: [...cut.on, { id: 'top', kind: 'cone' }] },
    { shaded: 1 },
    { extra: 1 },
  ])
    expect(isSolidMark({ ...cut, ...patch }, isId)).toBe(false);
});

it('stores a place on the face between two parts on the part standing on it', () => {
  const form: SolidForm = [cube, pyramid];
  const marks = [
    // A point P on the cube's top, alone, and the line VP from the apex to it.
    { at: spot(0, 1), id: 'p', text: 'P', type: 'point' },
    { from: corner(1, 4), id: 'vp', to: spot(0, 1), type: 'segment' },
    // E renamed and a diagonal EG of that face; the cube's space diagonal AG.
    { at: corner(0, 4), id: '', text: 'Q', type: 'name' },
    { from: corner(0, 4), id: 'eg', to: corner(0, 6), type: 'segment' },
    { from: corner(0, 0), id: 'ag', to: corner(0, 6), type: 'segment' },
  ] satisfies PlacedMark[];
  const stored = marks.map((mark) => storedMark(form, mark));
  expect(stored.map(({ on }) => on.map(({ id }) => id))).toEqual([
    ['pyramid'],
    ['pyramid'],
    ['pyramid'],
    ['pyramid'],
    ['cube'],
  ]);
  expect(stored[0]).toMatchObject({ at: spot(0, 0) });
  const name = nameId({ id: 'pyramid', kind: 'pyramid' }, 0);
  expect(stored[2].id).toBe(name);
  // Drawn, each is where the editor catches it.
  expect(placedMarks(form, stored)).toEqual(
    marks.map((mark, i) => ({ ...mark, id: stored[i].id }))
  );
  // The cube turned to a cuboid: P stays with VP, E's name with them; the
  // cube's space diagonal is kept for a change back.
  const turned: SolidForm = [{ ...NEW_PARTS.cuboid, id: 'cube' }, pyramid];
  expect(ids(placedMarks(turned, stored))).toEqual(['p', 'vp', name, 'eg']);
});

it('keeps P with VP when the part under them comes off', () => {
  const form: SolidForm = [cube, cuboid, pyramid];
  const stored = [
    storedMark(form, { at: spot(1, 1), id: 'p', text: 'P', type: 'point' }),
    storedMark(form, {
      from: corner(2, 4),
      id: 'vp',
      to: spot(1, 1),
      type: 'segment',
    }),
    // The cuboid's space diagonal, from the corner it shares with the cube.
    storedMark(form, {
      from: corner(0, 4),
      id: 'own',
      to: corner(1, 6),
      type: 'segment',
    }),
  ];
  expect(stored.map(({ on }) => on.map(({ id }) => id))).toEqual([
    ['pyramid'],
    ['pyramid'],
    ['cuboid'],
  ]);
  const after = restack(cube, [pyramid]);
  expect(placedMarks(after, stored)).toEqual([
    { at: spot(0, 1), id: 'p', text: 'P', type: 'point' },
    { from: corner(1, 4), id: 'vp', to: spot(0, 1), type: 'segment' },
  ]);
});

it('clears the marks in view and those of removed parts, not those of other kinds', () => {
  const form: SolidForm = [cube, cuboid, pyramid];
  const marks = [
    { from: corner(0, 0), id: 'base', to: corner(0, 2), type: 'segment' },
    { from: corner(0, 4), id: 'cuboid', to: corner(1, 6), type: 'segment' },
    { from: corner(2, 4), id: 'pyramid', to: centre(2, 1), type: 'segment' },
  ] satisfies PlacedMark[];
  const stored = marks.map((mark) => storedMark(form, mark));
  // The base a cuboid now, the middle cuboid off.
  const after = restack({ ...NEW_PARTS.cuboid, id: 'cube' }, [pyramid]);
  expect(ids(clearedMarks(after, stored))).toEqual(['base']);
});

/** A card's form and marks in a Y.Doc of its own, as a peer holds them, with
 * its own Undo. */
function peer(clientID: number) {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  const card = doc.getMap<unknown>('card');
  const marks = () => card.get('marks') as Y.Map<ElementEntry<SolidMark>>;
  const undo = new Y.UndoManager(card, { trackedOrigins: new Set(['local']) });
  const form = () => card.get('form') as SolidForm;
  /** As the editor writes a change: the marks, or the form alone. */
  const write = (list: SolidMark[] | null, next?: SolidForm) => {
    doc.transact(() => {
      if (next) card.set('form', next);
      if (list) writeElements(marks(), list);
    }, 'local');
    undo.stopCapturing();
  };
  return {
    doc,
    form,
    marks: () => readElements(marks().entries()),
    /** As the editor takes the part at `index` off. */
    remove(index: number) {
      const rest = form().slice(1) as SolidTop[];
      rest.splice(index - 1, 1);
      write(null, restack(form()[0], rest));
    },
    /** As the editor changes the bottom part's size. */
    resizeBase() {
      write(null, [
        { a: 5, id: 'cube', kind: 'cube' },
        ...(form().slice(1) as SolidTop[]),
      ]);
    },
    undo,
    write,
  };
}

/** Two peers from one card, `first` writing first; `merge` swaps their
 * updates. */
function peers(form: SolidForm, marks: SolidMark[], first: number) {
  const a = peer(first);
  const b = peer(3 - first);
  a.doc.transact(() => a.doc.getMap('card').set('marks', new Y.Map()));
  a.write(marks, form);
  a.undo.clear();
  Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc));
  const merge = () => {
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(b.doc));
    Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc));
  };
  return { a, b, merge };
}

const tower: SolidForm = [
  cube,
  cuboid,
  { ...NEW_TOPS.cuboid, id: 'upper' },
  pyramid,
];
/** The line of the part at `k` alone, as the editor catches it: a cuboid's
 * space diagonal from the corner below it, a pyramid's apex to a side's
 * centre. */
const line = (form: SolidForm, k: number): PlacedMark =>
  form[k].kind === 'pyramid'
    ? { from: corner(k, 4), id: form[k].id, to: centre(k, 1), type: 'segment' }
    : {
        from: corner(k - 1, 4),
        id: form[k].id,
        to: corner(k, 6),
        type: 'segment',
      };
const own = (k: number) => storedMark(tower, line(tower, k));
/** Each top part's line, on the part where it now stands. */
const lines = (form: SolidForm) =>
  form.slice(1).map((_, i) => line(form, i + 1));

it("shows a part's marks again when a peer's form wins over its removal", () => {
  const won: number[] = [];
  for (const first of [1, 2]) {
    const { a, b, merge } = peers(tower, [1, 2, 3].map(own), first);
    a.remove(1);
    b.resizeBase();
    merge();
    // The removal wrote only the form: every mark is kept, and those of the
    // parts in whichever form won are drawn on their own parts.
    const form = a.form();
    won.push(form.length);
    expect(a.marks()).toEqual(b.marks());
    expect(a.marks()).toHaveLength(3);
    expect(placedMarks(form, a.marks())).toEqual(lines(form));
  }
  expect(won.sort()).toEqual([3, 4]);
});

it('keeps every mark on its own part when two people take parts off at once', () => {
  for (const first of [1, 2]) {
    const { a, b, merge } = peers(tower, [1, 2, 3].map(own), first);
    a.remove(1);
    b.remove(2);
    merge();
    expect(a.marks()).toEqual(b.marks());
    // Whichever removal won, the other part is back with its marks, and no
    // mark moved to another part.
    const form = a.form();
    expect(form).toHaveLength(3);
    expect(placedMarks(form, a.marks())).toEqual(lines(form));
  }
});

it("keeps a peer's mark made as a part comes off on its own part, and one on that part for Undo", () => {
  for (const first of [1, 2]) {
    const { a, b, merge } = peers(tower, [], first);
    a.remove(1);
    // Made before the removal reached them: on the pyramid, and on the
    // cuboid that came off.
    b.write([own(3), own(1)]);
    merge();
    const form = a.form();
    expect(form.map(({ id }) => id)).toEqual(['cube', 'upper', 'pyramid']);
    expect(placedMarks(form, a.marks())).toEqual([line(form, 2)]);
    // Kept, and back with its part.
    a.undo.undo();
    merge();
    expect(ids(placedMarks(a.form(), a.marks()))).toEqual([
      'pyramid',
      'cuboid',
    ]);
  }
});

it('never takes a card past what the board keeps as removals are undone', () => {
  const { a, b, merge } = peers([cube], [], 1);
  for (let round = 0; round < 9; round++) {
    // B stacks a cuboid and draws on it as far as the editor lets it; A takes
    // it off.
    const form: SolidForm = [cube, { ...NEW_TOPS.cuboid, id: `top${round}` }];
    const list = b.marks();
    const room = Math.min(SOLID_MARKS_MAX, SOLID_MARKS_KEPT_MAX - list.length);
    const added = Array.from({ length: room }, (_, i) =>
      storedMark(form, { ...line(form, 1), id: `${round}-${i}` })
    );
    b.write([...list, ...added], form);
    merge();
    a.remove(1);
    merge();
  }
  for (let round = 0; round < 9; round++) a.undo.undo();
  merge();
  // Undo brought parts back, never marks: what the editor kept, under the
  // board's bound.
  expect(a.marks()).toHaveLength(SOLID_MARKS_KEPT_MAX);
  expect(a.marks().length).toBeLessThan(mergedCap(SOLID_MARKS_KEPT_MAX));
});
