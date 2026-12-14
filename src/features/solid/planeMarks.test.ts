import { expect, it } from 'vitest';
import {
  DEFAULT_TURN,
  degreesAt,
  figureOf,
  planeBend,
  project,
} from './figure';
import { type SolidForm, storedMark } from './form';
import { dot, solidOf, sub, type Vec3 } from './mesh';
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

it('constructs both plane angles in the 2022 Paper 2 cube using the diagram lettering', () => {
  const F: Vec3 = [0, 0, 0],
    A: Vec3 = [1, 0, 0],
    G: Vec3 = [0, 1, 0],
    H: Vec3 = [0, 1, 1];
  const alpha = planeBend(A, F, G, H);
  const beta = planeBend(F, H, A, G);
  if (!alpha || !beta) throw new Error('Missing cube angle');
  expect(alpha.middle).toEqual(F);
  expect(degreesAt(alpha.middle, ...alpha.arms)).toBeCloseTo(45);
  expect(beta.middle).toEqual([0, 0.5, 0.5]);
  expect(degreesAt(beta.middle, ...beta.arms)).toBeCloseTo(90);
});

it('clips the perpendiculars to the triangles when the two projections differ', () => {
  const a: Vec3 = [0, 0, 0],
    b: Vec3 = [4, 0, 0],
    c: Vec3 = [0, 4, 0],
    d: Vec3 = [4, 4, 4];
  const bend = planeBend(a, b, c, d);
  expect(bend).toEqual({
    arms: [
      [2, 2, 0],
      [2, 2, 2],
    ],
    middle: [2, 0, 0],
  });
  expect(planeBend(b, a, c, d)).toEqual(bend);
  if (!bend) throw new Error('Missing angle');
  for (const arm of bend.arms)
    expect(dot(sub(b, a), sub(arm, bend.middle))).toBeCloseTo(0);
  // D on the far side of the line keeps its own arm: the angle is obtuse.
  const obtuse = planeBend(a, b, c, [4, -4, -4]);
  if (!obtuse) throw new Error('Missing angle');
  expect(obtuse.arms).toEqual([
    [2, 2, 0],
    [2, -2, -2],
  ]);
  expect(degreesAt(obtuse.middle, ...obtuse.arms)).toBeCloseTo(135);
  expect(planeBend(a, b, c, [1, 1, 0])).toBeNull();
  expect(planeBend(a, a, c, d)).toBeNull();
  expect(planeBend(a, b, b, d)).toBeNull();
});
