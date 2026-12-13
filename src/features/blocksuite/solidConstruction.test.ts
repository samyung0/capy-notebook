import { expect, it } from 'vitest';
import { fromPreset } from '@/features/solid/construction';
import { DEFAULT_TURN, project } from '@/features/solid/figure';
import { add, mean, type Vec } from '@/features/solid/mesh';
import {
  beginRaise,
  type Draft,
  draftPreview,
  grabRaise,
} from './solidConstruction';

function attachment(kind: 'pyramid' | 'prism') {
  const source = fromPreset([{ h: 6, id: 'p', kind: 'pyramid', w: 5 }]);
  if (!source) throw new Error('invalid preset');
  const op = beginRaise(source, 0, kind);
  op.value = '4';
  op.footprint = '50';
  const draft: Draft = { op, source };
  const view = () =>
    project(
      [{ ...draftPreview(draft), id: 'p' }],
      DEFAULT_TURN,
      { h: 600, w: 800, x: 0, y: 0 },
      'ball',
      0,
      draft.drag?.hold
    );
  const p = view();
  // The base of the inset starts at F, followed by the new apex or top.
  const base = mean(p.solid.vertices.slice(5, 9));
  const top = mean(p.solid.vertices.slice(9, kind === 'pyramid' ? 10 : 13));
  const drag = (at: Vec) => {
    const handle = grabRaise(draft, p, at, () => {});
    if (!handle) throw new Error('missing handle');
    return handle;
  };
  return { base, drag, op, p, top, view };
}

for (const kind of ['pyramid', 'prism'] as const) {
  it(
    'moves the ' +
      kind +
      ' handle in its own plane and restores typed values on cancellation',
    () => {
      const { drag, op, p, top, view } = attachment(kind);
      const moving = drag(p.onScreen(top));
      const target = p.onScreen(add(top, [1, 0, 0.5]));
      moving.move(target);
      expect(op.shift).toEqual(['1', '-0.5']);
      expect(op.value).toBe('4');
      expect(view().points[0]).toEqual(p.points[0]);
      moving.end(false);
      expect(op.shift).toEqual(['0', '0']);
    }
  );
}
it('keeps the last valid inset position and carries the top along', () => {
  const { base, drag, op, p, view } = attachment('prism');
  const moving = drag(p.onScreen(base));
  moving.move(p.onScreen(add(base, [0.5, 0, 0])));
  moving.move(p.onScreen(add(base, [4, 0, 0])));
  moving.end(true);
  expect(op.position).toEqual(['0.5', '0']);
  expect(op.shift).toEqual(['0', '0']);
  const part = view().form[0];
  if (part.kind !== 'surface') throw new Error('missing preview');
  expect(part.vertices[5]).toEqual([-0.75, -3, 1.25]);
  expect(part.vertices[9]).toEqual([-0.75, -7, 1.25]);
});
