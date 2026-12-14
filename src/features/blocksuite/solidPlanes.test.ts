import { expect, it } from 'vitest';
import { DEFAULT_TURN, figureOf, project } from '@/features/solid/figure';
import type { PlacedMark, SolidBase } from '@/features/solid/form';
import { PlaneGuide } from './solidPlanes';

const pyramid: SolidBase = { h: 6, id: 'p', kind: 'pyramid', w: 5 };

function guide(
  part: SolidBase,
  tool: 'angle' | 'foot',
  marks: PlacedMark[] = []
) {
  const p = project(
    [part],
    DEFAULT_TURN,
    { h: 400, w: 500, x: 0, y: 0 },
    'ball',
    0
  );
  return new PlaneGuide(p, figureOf(p, 'dashed', []), marks, 'snapshot', tool);
}

it('starts Angle on direct picks and clears a guided preview on switching modes', () => {
  const angle = guide(pyramid, 'angle');
  expect(angle.direct).toBe(true);
  expect(angle.angleModes).toEqual(['lineFace', 'faceAngle', 'planeAngle']);
  angle.chooseAngle('faceAngle');
  angle.pick(1);
  angle.pick(0);
  expect(angle.preview?.mark.type).toBe('faceAngle');
  angle.chooseAngle('lineFace');
  expect(angle.preview).toBeNull();
  angle.chooseAngle('direct');
  expect(angle.direct).toBe(true);
});

it('offers guided angles when the solid or an added diagonal supports them', () => {
  const box: SolidBase = { a: 4, id: 'c', kind: 'cube' };
  expect(guide(box, 'angle').angleModes).toEqual(['faceAngle', 'planeAngle']);
  const diagonal: PlacedMark = {
    from: { corner: 0, part: 0 },
    id: 'd',
    to: { corner: 6, part: 0 },
    type: 'segment',
  };
  expect(guide(box, 'angle', [diagonal]).angleModes).toEqual([
    'lineFace',
    'faceAngle',
    'planeAngle',
  ]);
  const sphere = guide({ id: 's', kind: 'sphere', r: 3 }, 'angle');
  expect(sphere.direct).toBe(true);
  expect(sphere.angleModes).toEqual([]);
});

it('keeps Construct on perpendiculars', () => {
  const foot = guide(pyramid, 'foot');
  expect(foot.angleModes).toEqual([]);
  foot.pick(4);
  foot.pick(0);
  expect(foot.preview).toMatchObject({ mark: { type: 'segment' }, value: 6 });
});

it('guides a diagonal from four point picks and keeps the selected planes across turns', () => {
  const part: SolidBase = { a: 4, id: 's', kind: 'cube' };
  const angle = guide(part, 'angle');
  angle.chooseAngle('planeAngle');
  for (const [i, index] of [5, 7, 0, 4].entries()) {
    const p = project(
      [part],
      { pitch: 21, yaw: -33 + i * 8 },
      { h: 400, w: 400, x: 0, y: 0 },
      'ball',
      0
    );
    const at = p.onScreen(p.solid.vertices[p.solid.parts[0].corners[index]]);
    const hit = angle.hit(p, at);
    expect(hit).toBe(index);
    angle.pick(hit);
  }
  expect(angle.preview?.value).toBeCloseTo(54.735_61, 4);
  expect(angle.preview?.mark).toMatchObject({
    at: [5, 7, 0, 4].map((corner) => ({ corner, part: 0 })),
    type: 'planeAngle',
  });
  angle.chooseAngle('direct');
  expect(angle.preview).toBeNull();
});

it('uses a placed point as the second plane and ignores coplanar picks', () => {
  const angle = guide(pyramid, 'angle', [
    {
      at: { edge: [0, 4], part: 0, t: 0.5 },
      id: 'm',
      text: 'M',
      type: 'point',
    },
  ]);
  angle.chooseAngle('planeAngle');
  for (const index of [0, 1, 2, 3]) angle.pick(index);
  expect(angle.preview).toBeNull();
  angle.pick(5);
  expect(angle.preview?.value).toBeCloseTo(67.38, 2);
});

it('takes both endpoints of a drawn diagonal with one click', () => {
  const part: SolidBase = { a: 4, id: 's', kind: 'cube' };
  const p = project(
    [part],
    DEFAULT_TURN,
    { h: 500, w: 500, x: 0, y: 0 },
    'ball',
    0
  );
  const angle = guide(part, 'angle', [
    {
      from: { corner: 5, part: 0 },
      id: 'd',
      to: { corner: 7, part: 0 },
      type: 'segment',
    },
  ]);
  angle.chooseAngle('planeAngle');
  const [a, b] = [5, 7].map((i) => p.points[p.solid.parts[0].corners[i]]);
  const hit = angle.hit(p, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
  expect(hit).toEqual([5, 7]);
  angle.pick(hit);
  angle.pick(0);
  angle.pick(4);
  expect(angle.preview?.value).toBeCloseTo(54.735_61, 4);
});
