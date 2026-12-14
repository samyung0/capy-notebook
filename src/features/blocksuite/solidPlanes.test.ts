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
  expect(angle.angleModes).toEqual(['lineFace', 'faceAngle']);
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
  expect(guide(box, 'angle').angleModes).toEqual(['faceAngle']);
  const diagonal: PlacedMark = {
    from: { corner: 0, part: 0 },
    id: 'd',
    to: { corner: 6, part: 0 },
    type: 'segment',
  };
  expect(guide(box, 'angle', [diagonal]).angleModes).toEqual([
    'lineFace',
    'faceAngle',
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
