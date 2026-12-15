import { expect, it } from 'vitest';
import { type Statistics, statisticsSchema } from './statisticsData';

const summary = {
  kind: 'box',
  values: [-1_000_000, -0.001, 0, 0, 1_000_000],
} satisfies Statistics;
const histogram = {
  edges: [-1.125, 0, 2.5],
  frequencies: [0, 1_000_000],
  kind: 'histogram',
  xLabel: 'Time (min)',
  yLabel: 'Frequency density',
} satisfies Statistics;
const stemLeaf = {
  key: '3 | 2 means 32',
  kind: 'stemLeaf',
  rows: [
    { leaves: '0  1 a', stem: '-1' },
    { leaves: '', stem: '0' },
  ],
} satisfies Statistics;

const accepts = (data: unknown) => statisticsSchema.safeParse(data).success;

it('preserves tied quartiles, uneven bins, zero counts and literal leaf text', () => {
  for (const data of [summary, histogram, stemLeaf]) {
    expect(statisticsSchema.parse(data)).toEqual(data);
    expect(accepts({ ...data, extra: 0 })).toBe(false);
  }
});

it('requires an ordered five-number summary with extent and bounded precision', () => {
  for (const values of [
    [0, 1, 2, 3],
    [0, 1, 2, 3, 4, 5],
    [0, 2, 1, 3, 4],
    [3, 3, 3, 3, 3],
    [0, 0.0001, 1, 2, 3],
    [0, 1, 2, 3, 1_000_001],
    [0, 1, 2, 3, Number.POSITIVE_INFINITY],
    [0, 1, 2, 3, '4'],
  ])
    expect(accepts({ kind: 'box', values })).toBe(false);
  const error = statisticsSchema.safeParse({
    kind: 'box',
    values: [0, 1, 3, 2, 4],
  }).error;
  expect(error?.issues[0].path).toEqual(['values', 3]);
});

it('pairs every frequency with two distinct ordered edges and requires a positive total', () => {
  for (const patch of [
    { edges: [0, 1] },
    { edges: [0, 0, 1] },
    { edges: [0, 2, 1] },
    { edges: [0, 1, 2.0001] },
    { frequencies: [0, 0] },
    { frequencies: [1, -1] },
    { frequencies: [1, 2.5] },
    { frequencies: [1, 1_000_001] },
    { edges: [0], frequencies: [] },
  ])
    expect(accepts({ ...histogram, ...patch })).toBe(false);
  const bins = (n: number) => ({
    ...histogram,
    edges: Array.from({ length: n + 1 }, (_, i) => i),
    frequencies: new Array(n).fill(1),
  });
  expect(accepts(bins(24))).toBe(true);
  expect(accepts(bins(25))).toBe(false);
});

it('counts code points, limits rows, and checks every field including optional empty leaves', () => {
  const row = { leaves: '🟩'.repeat(32), stem: '🟦'.repeat(6) };
  const many = {
    key: '🟧'.repeat(48),
    kind: 'stemLeaf',
    rows: new Array(16).fill(row),
  };
  expect(accepts(many)).toBe(true);
  expect(accepts({ ...many, rows: new Array(17).fill(row) })).toBe(false);
  expect(accepts({ ...many, rows: [] })).toBe(false);
  expect(accepts({ ...many, key: many.key + 'a' })).toBe(false);
  for (const patch of [
    { stem: ' ' },
    { stem: row.stem + 'a' },
    { leaves: row.leaves + 'a' },
    { extra: true },
  ])
    expect(accepts({ ...stemLeaf, rows: [{ ...row, ...patch }] })).toBe(false);
  expect(accepts({ ...histogram, xLabel: '🟦'.repeat(32) })).toBe(true);
  expect(accepts({ ...histogram, xLabel: '🟦'.repeat(33) })).toBe(false);
  for (const label of [
    '  ',
    'a\t',
    'a\n',
    'a\x00',
    'a\x1f',
    'a\x7f',
    'a\u2028',
    'a\u2029',
  ])
    expect(accepts({ ...histogram, yLabel: label })).toBe(false);
});

it('accepts raw counts for both line diagrams and requires two midpoints for a polygon', () => {
  const one = { ...histogram, edges: [-1, 2], frequencies: [3] };
  expect(accepts({ ...one, kind: 'cumulativeFrequency' })).toBe(true);
  expect(accepts({ ...one, kind: 'frequencyPolygon' })).toBe(false);
  for (const kind of ['cumulativeFrequency', 'frequencyPolygon']) {
    expect(accepts({ ...histogram, kind })).toBe(true);
    expect(accepts({ ...histogram, frequencies: [1.5, 1], kind })).toBe(false);
  }
});

it('bounds exam grids in small intervals and stores only the axes', () => {
  const x = { divisions: 10, label: '', max: 0.2, min: -0.1, step: 0.03 };
  const y = { divisions: 2, label: 'Frequency', max: 35, min: 0, step: 10 };
  const grid = { kind: 'examGrid', x, y };
  expect(statisticsSchema.parse(grid)).toEqual(grid);
  expect(accepts({ ...grid, frequencies: [12, 28, 30, 22, 8] })).toBe(false);
  expect(accepts({ ...grid, y: { ...y, points: [[0, 1]] } })).toBe(false);
  for (const patch of [
    { min: 0.2 },
    { step: 0 },
    { step: 0.301 },
    { max: 0.201 },
    { divisions: 1.5 },
    { divisions: 0 },
    { divisions: 11 },
  ]) {
    expect(accepts({ ...grid, x: { ...x, ...patch } })).toBe(false);
  }
});

it('accepts independent box scales that cover the full summary', () => {
  const axis = { divisions: 2, label: 'Age', max: 44, min: 20, step: 4 };
  const scaled = { axis, kind: 'box', values: [22, 26, 34, 36, 42] };
  expect(statisticsSchema.parse(scaled)).toEqual(scaled);
  expect(accepts({ ...scaled, axis: { ...axis, max: 42, min: 22 } })).toBe(
    true
  );
  for (const patch of [{ min: 23 }, { max: 41 }, { step: 0 }, { divisions: 0 }])
    expect(accepts({ ...scaled, axis: { ...axis, ...patch } })).toBe(false);
});

it('stores custom labels and axis-free box shapes without a second set of values', () => {
  const shape = { kind: 'box', positions: [0, 15.625, 30, 30, 100] };
  const custom = {
    ...shape,
    axisLabel: 'Time (s)',
    labels: ['a', '12.1', '', 'b', '18.1'],
  };
  for (const box of [shape, custom]) {
    expect(statisticsSchema.parse(box)).toEqual(box);
    expect(accepts({ ...box, values: summary.values })).toBe(false);
  }
  expect(accepts({ ...shape, axisLabel: 'Time (s)' })).toBe(false);
  expect(accepts({ ...shape, labels: ['a', 'b'] })).toBe(false);
  for (const positions of [
    [-1, 2, 3, 4, 5],
    [0, 0, 0, 0, 0],
    [1, 2, 4, 3, 5],
    [0, 0.0011, 2, 3, 4],
    [0, 16, 52, 75, 101],
  ])
    expect(accepts({ ...shape, positions })).toBe(false);
});

it('keeps exam bar labels separate from visual heights', () => {
  const bar = { category: '24', height: 90.125, label: 'k' };
  const chart = {
    bars: [{ category: '23', height: 0, label: '' }, bar],
    kind: 'examBars',
    xLabel: 'Books read',
    yLabel: '',
  };
  expect(statisticsSchema.parse(chart)).toEqual(chart);
  expect(accepts({ ...chart, bars: new Array(24).fill(bar) })).toBe(true);
  expect(accepts({ ...chart, bars: new Array(25).fill(bar) })).toBe(false);
  for (const patch of [
    { category: ' ' },
    { label: '1234567' },
    { height: 101 },
    { height: 0 },
    { height: 1.0001 },
    { value: 20 },
  ])
    expect(accepts({ ...chart, bars: [{ ...bar, ...patch }] })).toBe(false);
});

it('accepts a headed stem-and-leaf table independently of its optional key', () => {
  const headings = { leaves: 'Leaves (units)', stem: 'Stem (tens)' };
  const table = {
    borderless: true,
    headings,
    kind: 'stemLeaf',
    rows: stemLeaf.rows,
  };
  expect(statisticsSchema.parse(table)).toEqual(table);
  expect(accepts({ ...table, key: stemLeaf.key })).toBe(true);
  expect(accepts({ ...table, headings: { ...headings, stem: ' ' } })).toBe(
    false
  );
});

it('keeps presentation options with the chart they describe', () => {
  const boxes = { boldBox: true, noCaps: true, noFill: true, shallowBox: true };
  expect(accepts({ ...summary, ...boxes })).toBe(true);
  expect(
    accepts({ ...histogram, kind: 'cumulativeFrequency', straight: true })
  ).toBe(true);
  expect(accepts({ ...histogram, straight: true })).toBe(false);
  expect(accepts({ ...histogram, ...boxes })).toBe(false);
  expect(accepts({ ...summary, borderless: 'true' })).toBe(false);
});
