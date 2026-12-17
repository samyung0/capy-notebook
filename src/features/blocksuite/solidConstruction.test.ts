import { expect, it } from 'vitest';
import { fromPreset } from '@/features/solid/construction';
import { DEFAULT_TURN, figureOf, project } from '@/features/solid/figure';
import { isSolidForm } from '@/features/solid/form';
import { add, mean, samePlace, type Vec } from '@/features/solid/mesh';
import { translated } from '@/features/solid/moveSurface';
import { carryDiscarded } from '@/features/solid/surface';
import {
  beginRaise,
  type Draft,
  draftClick,
  draftPreview,
  draftSectionLabel,
  grabRaise,
  outcome,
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

it('picks an interior face point in the original coordinates and previews the intact solid', () => {
  const source = fromPreset([{ d: 4, h: 4, id: 'box', kind: 'cuboid', w: 6 }]);
  if (!source) throw new Error('missing box');
  for (const point of source.vertices) point[1] += 6;
  const draft: Draft = { op: { mode: 'cut', sites: [] }, source };
  const box = { h: 650, w: 800, x: 0, y: 0 };
  const view = project(
    [{ ...source, id: 'box' }],
    DEFAULT_TURN,
    box,
    'ball',
    0
  );
  draftClick(draft, view, box, view.onScreen([0, 0, 2]));
  const op = draft.op;
  if (op.mode !== 'cut') throw new Error('missing cut');
  expect(op.sites[0]).toMatchObject({
    face: 2,
    point: [expect.closeTo(0), expect.closeTo(6), expect.closeTo(2)],
  });
  op.sites.push({ a: 1, b: 5, t: 0.5 }, { a: 2, b: 6, t: 0.5 });
  op.result = 'outline';
  expect(draftPreview(draft)).toBe(source);
  expect(draftSectionLabel(draft)).toBeNull();
  op.measure = 'area';
  const label = draftSectionLabel(draft);
  expect(label?.measure).toBe('area');
  expect(label?.at).toHaveLength(4);
  op.result = 'section';
  expect(outcome(draft)?.vertices).toHaveLength(4);

  op.result = undefined;
  op.parallel = { face: 0, unit: 'percent', value: '40' };
  draftClick(draft, view, box, view.onScreen([0, 0, 2]));
  expect(op.parallel.face).toBe(2);
  expect(op.sites).toHaveLength(3);
  op.result = 'outline';
  op.measure = 'distance';
  expect(draftSectionLabel(draft)).toMatchObject({
    base: 2,
    measure: 'distance',
  });
  const refs = draftSectionLabel(draft)?.at;
  expect(draftPreview(draft)).toBe(source);
  op.result = 'section';
  const section = outcome(draft);
  if (!section) throw new Error('missing parallel section');
  for (const v of section.vertices) expect(v[2]).toBeCloseTo(0.4);
  op.parallel = { face: 2, unit: 'height', value: '1.6' };
  expect(outcome(draft)).toEqual(section);
  op.result = 'outline';
  expect(draftSectionLabel(draft)?.at).toEqual(refs);
});

it('clips a dotted pyramid apex to the removed side and fits it in the card', () => {
  const source = fromPreset([{ h: 6, id: 'p', kind: 'pyramid', w: 5 }]);
  if (!source) throw new Error('missing pyramid');
  const draft: Draft = {
    op: {
      dotted: true,
      mode: 'cut',
      parallel: { face: 0, unit: 'percent', value: '50' },
      result: 'negative',
      sites: [],
    },
    source,
  };
  const shape = outcome(draft);
  if (!shape) throw new Error('missing cut');
  expect(shape.discarded).toHaveLength(4);
  for (const edge of shape.discarded ?? [])
    expect(edge.map((p) => p[1]).sort()).toEqual([0, 3]);
  const form = [{ id: 'kept', ...shape }] as const;
  expect(isSolidForm(form, () => true)).toBe(true);
  const p = project(
    form,
    DEFAULT_TURN,
    { h: 300, w: 300, x: 0, y: 0 },
    'box',
    20
  );
  const fig = figureOf(p, 'hidden', []);
  expect(fig.discarded).toHaveLength(4);
  expect(fig.names).toHaveLength(8);
  for (const [x, y] of fig.discarded.flat()) {
    expect(Math.min(x, y)).toBeGreaterThanOrEqual(19.99);
    expect(Math.max(x, y)).toBeLessThanOrEqual(280.01);
  }
});

it('keeps a dotted cutaway on the corners it meets through later edits', () => {
  const source = fromPreset([{ h: 6, id: 'p', kind: 'pyramid', w: 5 }]);
  if (!source) throw new Error('missing pyramid');
  const cut = outcome({
    op: {
      dotted: true,
      mode: 'cut',
      parallel: { face: 0, unit: 'percent', value: '50' },
      result: 'negative',
      sites: [],
    },
    source,
  });
  if (!cut?.discarded) throw new Error('missing cut');
  const rim = cut.vertices.findIndex((v) =>
    cut.discarded?.some(([a]) => samePlace(a, v))
  );
  // A rim corner moved by free deform takes its dotted line with it.
  const moved = translated(
    cut,
    { index: rim, kind: 'vertex' },
    [0, 0.5, 0],
    true
  );
  if (!moved) throw new Error('move refused');
  const carried = carryDiscarded(cut, {
    faces: moved.faces,
    kind: 'surface',
    vertices: moved.vertices,
  });
  expect(carried.discarded).toHaveLength(4);
  expect(
    carried.discarded?.some(([a]) => samePlace(a, moved.vertices[rim]))
  ).toBe(true);
  // Edit as text saved unchanged keeps every line.
  const { discarded: _, ...text } = cut;
  expect(carryDiscarded(cut, text).discarded).toEqual(cut.discarded);
  // A second cut below keeps the first cut's lines on the surviving rim.
  const again = outcome({
    op: {
      mode: 'cut',
      parallel: { face: 0, unit: 'percent', value: '50' },
      result: 'negative',
      sites: [],
    },
    source: cut,
  });
  if (!again) throw new Error('missing second cut');
  expect(again.discarded?.length).toBeGreaterThan(0);
  for (const line of again.discarded ?? [])
    expect(
      line.some((end) => again.vertices.some((v) => samePlace(v, end)))
    ).toBe(true);
});
