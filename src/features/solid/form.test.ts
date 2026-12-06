import { expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  type ElementEntry,
  readElements,
  writeElements,
} from '@/features/graph/keyed';
import {
  marksLeft,
  NEW_PARTS,
  NEW_TOPS,
  type PlacedMark,
  placedMarks,
  restack,
  type SolidBase,
  type SolidForm,
  type SolidMark,
  type SolidTop,
  storedMark,
} from './form';

/* Marks name the parts they stand on by id (Epo 2026-12-06, "Build both"):
 * where a place two parts share is stored, what a part changing or coming off
 * leaves, and two people changing parts at once. */

const corner = (part: number, index: number) => ({ corner: index, part });
/** A face's centre, as the editor catches it. */
const centre = (part: number, face: number) => ({ face, part, u: 0.5, v: 0.5 });

const cube = { ...NEW_PARTS.cube, id: 'cube' } as SolidBase;
const cuboid = { ...NEW_TOPS.cuboid, id: 'cuboid' } as SolidTop;
const pyramid = { ...NEW_TOPS.pyramid, id: 'pyramid' } as SolidTop;
const ids = (marks: PlacedMark[]) => marks.map(({ id }) => id);

it('stores a place two parts share on the part the mark goes with', () => {
  const form: SolidForm = [cube, pyramid];
  // The pyramid's height VO, its foot O caught on the cube's top: stored on
  // the pyramid's bottom.
  const height = storedMark(form, {
    from: corner(1, 4),
    id: 'vo',
    to: centre(0, 1),
    type: 'segment',
  });
  expect(height).toEqual({
    from: corner(0, 4),
    id: 'vo',
    on: [{ id: 'pyramid', kind: 'pyramid' }],
    to: centre(0, 0),
    type: 'segment',
  });
  // A diagonal of the cube's top stays the cube's.
  const diagonal = storedMark(form, {
    from: corner(0, 4),
    id: 'eg',
    to: corner(0, 6),
    type: 'segment',
  });
  expect(diagonal.on).toEqual([{ id: 'cube', kind: 'cube' }]);
  // Drawn, the foot is the cube's top centre again, where the editor catches it.
  expect(placedMarks(form, [height, diagonal])).toEqual([
    { from: corner(1, 4), id: 'vo', to: centre(0, 1), type: 'segment' },
    { from: corner(0, 4), id: 'eg', to: corner(0, 6), type: 'segment' },
  ]);
  // The cube turned to a cuboid: the pyramid's height stays, the cube's
  // diagonal is kept for a change back.
  const turned: SolidForm = [{ ...NEW_PARTS.cuboid, id: 'cube' }, pyramid];
  expect(ids(placedMarks(turned, [height, diagonal]))).toEqual(['vo']);
  expect(ids(placedMarks(form, [height, diagonal]))).toEqual(['vo', 'eg']);
});

it('keeps the marks of the part above when a middle part comes off', () => {
  const form: SolidForm = [cube, cuboid, pyramid];
  const height = storedMark(form, {
    from: corner(2, 4),
    id: 'vo',
    to: centre(1, 1),
    type: 'segment',
  });
  const own = storedMark(form, {
    from: corner(0, 4),
    id: 'own',
    to: corner(1, 6),
    type: 'segment',
  });
  const after = restack(cube, [pyramid]);
  const left = marksLeft([height, own], form, after);
  // The cuboid's own diagonal goes with it; the height stands on the cube.
  expect(left).toEqual([height]);
  expect(placedMarks(after, left)).toEqual([
    { from: corner(1, 4), id: 'vo', to: centre(0, 1), type: 'segment' },
  ]);
});

/** A card's form and marks in a Y.Doc of its own, as a peer holds them. */
function peer(clientID: number) {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  const card = doc.getMap<unknown>('card');
  const marks = () => card.get('marks') as Y.Map<ElementEntry<SolidMark>>;
  return {
    doc,
    form: () => card.get('form') as SolidForm,
    marks: () => readElements(marks().entries()),
    /** As the editor takes the part at `index` off. */
    remove(index: number) {
      const was = this.form();
      const rest = was.slice(1) as SolidTop[];
      rest.splice(index - 1, 1);
      const next = restack(was[0], rest);
      this.write(marksLeft(this.marks(), was, next), next);
    },
    /** As the editor writes a change: the marks, and the form with them. */
    write(list: SolidMark[], form?: SolidForm) {
      doc.transact(() => {
        if (form) card.set('form', form);
        writeElements(marks(), list);
      });
    },
  };
}

/** Two peers from one card, `first` writing first; `merge` swaps their
 * updates. */
function peers(form: SolidForm, marks: SolidMark[], first: number) {
  const a = peer(first);
  const b = peer(3 - first);
  a.doc.transact(() => a.doc.getMap('card').set('marks', new Y.Map()));
  a.write(marks, form);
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
/** A segment on a part alone, named by the part: a diagonal of a cuboid's
 * top, a pyramid's apex to a side's centre. */
const own = (part: number): SolidMark =>
  storedMark(tower, {
    from: corner(part, 4),
    id: tower[part].id,
    to: tower[part].kind === 'pyramid' ? centre(part, 1) : corner(part, 6),
    type: 'segment',
  });

it('keeps every mark on its own part when two people take parts off at once', () => {
  for (const first of [1, 2]) {
    const { a, b, merge } = peers(tower, [1, 2, 3].map(own), first);
    a.remove(1);
    b.remove(2);
    merge();
    expect(a.marks()).toEqual(b.marks());
    // Whichever form won, the pyramid's mark is on the pyramid and no mark
    // moved to another part.
    const form = a.form();
    const top = form.findIndex(({ id }) => id === 'pyramid');
    expect(placedMarks(form, a.marks())).toEqual([
      {
        from: corner(top, 4),
        id: 'pyramid',
        to: centre(top, 1),
        type: 'segment',
      },
    ]);
  }
});

it("keeps a peer's mark made as a part comes off on its own part, and one on that part shown with the old form", () => {
  for (const first of [1, 2]) {
    const { a, b, merge } = peers(tower, [], first);
    a.remove(1);
    // Made before the removal reached them: on the pyramid, and on the
    // cuboid that came off.
    b.write([own(3), own(1)]);
    merge();
    const form = a.form();
    expect(form.map(({ id }) => id)).toEqual(['cube', 'upper', 'pyramid']);
    expect(placedMarks(form, a.marks())).toEqual([
      { from: corner(2, 4), id: 'pyramid', to: centre(2, 1), type: 'segment' },
    ]);
    // Kept, and back with its part.
    expect(ids(placedMarks(tower, a.marks()))).toEqual(['pyramid', 'cuboid']);
  }
});
