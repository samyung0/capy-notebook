import { expect, it } from 'vitest';
import { DEFAULT_TURN, figureOf, project } from './figure';
import { type SolidForm, storedMark } from './form';
import { solidOf } from './mesh';
import { type PlaneSource, planeMark } from './planeMarks';

const form: SolidForm = [{ h: 6, id: '12345678', kind: 'pyramid', w: 5 }];
const p = project(
  form,
  DEFAULT_TURN,
  { h: 400, w: 500, x: 0, y: 0 },
  'ball',
  0
);
const apex = { corner: 4, part: 0 };
const base = { face: 0, part: 0 };

function construct(source: PlaneSource) {
  const result = planeMark(p.solid, source, base, 'm');
  if (!result) throw new Error('Missing construction');
  const stored = storedMark(form, result.mark);
  const drawn = figureOf(p, 'dashed', [stored]).marks.find(
    (m) => m.id === stored.id
  );
  return { ...result, drawn };
}

it('drops the perpendicular from a pyramid apex to the centre of its base', () => {
  const { mark, value, drawn } = construct({ at: apex, type: 'foot' });
  expect(value).toBe(6);
  expect(mark).toMatchObject({
    from: apex,
    to: { ...base, u: 0.5, v: 0.5 },
    type: 'segment',
  });
  expect(drawn?.squares).toHaveLength(1);
});

it('measures a sloping edge against its projection in the model', () => {
  const result = construct({
    line: [{ corner: 1, part: 0 }, apex],
    type: 'lineFace',
  });
  expect(result.value).toBeCloseTo(
    (Math.atan2(6, Math.hypot(2.5, 2.5)) * 180) / Math.PI,
    8
  );
  expect(result.drawn?.lines).toHaveLength(2);
  expect(result.drawn?.squares).toHaveLength(1);
});

it('measures the dihedral from arms perpendicular to the shared edge', () => {
  const result = construct({ face: { face: 1, part: 0 }, type: 'faceAngle' });
  expect(result.value).toBeCloseTo((Math.atan2(6, 2.5) * 180) / Math.PI, 8);
  expect(result.drawn?.lines).toHaveLength(2);
  expect(result.drawn?.arc).toBeDefined();
});

it('keeps perpendicular feet on a finite custom face and refuses one beyond it', () => {
  const solid = solidOf([
    {
      faces: [
        [0, 1, 2, 3],
        [1, 4, 2],
        [0, 5, 3],
      ],
      id: '12345678',
      kind: 'surface',
      vertices: [
        [0, 0, 0],
        [3, 0, 0],
        [3, 3, 0],
        [0, 3, 0],
        [5, 1, 3],
        [1, 1, 3],
      ],
    },
  ]);
  const result = planeMark(
    solid,
    { at: { corner: 5, part: 0 }, type: 'foot' },
    base,
    'm'
  );
  expect(result?.value).toBeCloseTo(3);
  const foot = planeMark(
    solid,
    { at: { corner: 4, part: 0 }, type: 'foot' },
    base,
    'm'
  );
  expect(foot).toBeNull();
});
