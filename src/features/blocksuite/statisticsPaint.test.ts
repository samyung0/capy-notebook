import { expect, it, vi } from 'vitest';
import { EXPORT_PAPER } from '@/features/graph/paper';
import { SvgRecorder } from '@/features/graph/svg';
import type { Statistics } from './statisticsData';
import { drawStatistics } from './statisticsPaint';

function draw(data: Statistics, w = 600, h = 360) {
  const recorder = new SvgRecorder(
    w,
    h,
    (font, text) => Number.parseFloat(font) * text.length * 0.5
  );
  drawStatistics(recorder, { h, w, x: 0, y: 0 }, data, EXPORT_PAPER);
  return recorder.toString();
}

const histogram = {
  kind: 'histogram',
  xLabel: 'Age (years)',
  yLabel: 'Frequency density',
} as const;

it('gives equal-frequency bins equal area on a continuous scale', () => {
  const svg = draw({ ...histogram, edges: [2, 3, 6], frequencies: [3, 3] });
  expect(svg).toContain('<rect x="108" y="54" width="109" height="216"');
  expect(svg).toContain('<rect x="217" y="198" width="327" height="72"');
  expect(svg).toContain('>Age (years)</text>');
  expect(svg).toContain('>Frequency density</text>');
});

it('keeps both endpoints and staggers narrow bins without crowding the next label', () => {
  const svg = draw({
    ...histogram,
    edges: [0, 0.001, 0.002, 100],
    frequencies: [1, 0, 1],
  });
  expect(svg).toContain('<text x="108" y="289"');
  expect(svg).toContain('<text x="108" y="307"');
  expect(svg).toContain('>100</text>');
  expect(svg).not.toContain('>0.002</text>');
});

it('labels the full range of legal densities', () => {
  expect(
    draw({ ...histogram, edges: [-1e6, 999_999.999, 1e6], frequencies: [1, 0] })
  ).toContain('>5e-7</text>');
  expect(
    draw({
      ...histogram,
      edges: [999_999.997, 999_999.999, 1e6],
      frequencies: [0, 1e6],
    })
  ).toContain('>1000000000</text>');
});

it('plots frequency when every class has the same width', () => {
  const svg = draw({
    edges: [0, 10, 20, 30, 40],
    frequencies: [8, 13, 12, 7],
    kind: 'histogram',
    xLabel: 'Mass (g)',
    yLabel: 'Frequency',
  });
  expect(printed(svg).slice(0, 4)).toEqual(['0', '5', '10', '15']);
  expect(svg).toContain('<rect x="217" y="82.8" width="109" height="187.2"');
});

it('centers the box in a tall frame with one tick per distinct summary value', () => {
  const svg = draw({ kind: 'box', values: [0, 1, 1, 3, 4] }, 300, 360);
  expect(svg).toContain('<rect x="89" y="132" width="122" height="66"');
  expect(svg.match(/>1<\/text>/g)).toHaveLength(1);
});

it('leaves empty stems in place and preserves spaces and variables in SVG', () => {
  const svg = draw({
    key: '2 | 4 = 24',
    kind: 'stemLeaf',
    rows: [
      { leaves: '', stem: '1' },
      { leaves: '2  x 4', stem: '2' },
    ],
  });
  expect(svg).toContain('>1</text>');
  expect(svg).toContain('>2\u00a0 x 4</text>');
  expect(svg).toContain('>2 | 4 = 24</text>');
});

function trace(
  kind: 'frequencyPolygon' | 'cumulativeFrequency',
  edges: number[],
  frequencies: number[],
  straight?: boolean
) {
  const c = new SvgRecorder(600, 360, () => 0);
  const dots = vi.spyOn(c, 'arc');
  const curves = vi.spyOn(c, 'bezierCurveTo');
  drawStatistics(
    c,
    { h: 360, w: 600, x: 0, y: 0 },
    {
      edges,
      frequencies,
      kind,
      straight,
      xLabel: 'Time (min)',
      yLabel:
        kind === 'frequencyPolygon' ? 'Frequency' : 'Cumulative frequency',
    },
    EXPORT_PAPER
  );
  return {
    curves: curves.mock.calls,
    points: dots.mock.calls.map(([x, y]) => [x, y]),
  };
}

it('plots the five class midpoints at the original race counts (Pearson 1MA1/3H, Nov 2024 Q1)', () => {
  const { points, curves } = trace(
    'frequencyPolygon',
    [120, 140, 160, 180, 200, 220],
    [12, 28, 30, 22, 8]
  );
  expect(curves).toHaveLength(0);
  expect(points).toHaveLength(7);
  for (const [i, count] of [0, 12, 28, 30, 22, 8, 0].entries()) {
    expect(points[i][0]).toBeCloseTo(108 + (436 * (110 + 20 * i - 100)) / 140);
    expect(points[i][1]).toBeCloseTo(270 - (216 * count) / 30);
  }
});

it('closes a polygon on the axis at empty classes as wide as the end classes', () => {
  const edges = [0, 10, 30];
  const { points } = trace('frequencyPolygon', edges, [2, 5]);
  expect(points).toHaveLength(4);
  expect(points[0][0]).toBeCloseTo(108 + (436 * 5) / 60);
  expect(points[3][0]).toBeCloseTo(108 + (436 * 50) / 60);
  expect([points[0][1], points[3][1]]).toEqual([270, 270]);
  const svg = draw({
    edges,
    frequencies: [2, 5],
    kind: 'frequencyPolygon',
    xLabel: 'Mass (g)',
    yLabel: 'Frequency',
  });
  expect(printed(svg)).toEqual(
    expect.arrayContaining(['-10', '0', '30', '50'])
  );
});

it('plots the puzzle-time totals at upper bounds (Pearson 4WM2H/01, June 2025 Q14)', () => {
  const { points, curves } = trace(
    'cumulativeFrequency',
    [0, 10, 20, 30, 40, 50, 60],
    [8, 13, 12, 17, 7, 3]
  );
  expect(points).toHaveLength(7);
  expect(curves).toHaveLength(6);
  for (const [i, total] of [0, 8, 21, 33, 50, 57, 60].entries()) {
    expect(points[i][0]).toBeCloseTo(108 + (436 * i) / 6);
    expect(points[i][1]).toBeCloseTo(270 - (216 * total) / 60);
    if (i) expect(curves[i - 1].slice(-2)).toEqual(points[i]);
  }
  // Equal x spacing of the cubic controls makes t linear in time.
  // Check the two readings requested by parts (c) and (d) on the drawn curve.
  function totalAt(bin: number, t: number) {
    const [, a, , b, , end] = curves[bin];
    const u = 1 - t;
    const y =
      u ** 3 * points[bin][1] +
      3 * u * u * t * a +
      3 * u * t * t * b +
      t ** 3 * end;
    return ((270 - y) * 60) / 216;
  }
  expect(totalAt(2, 0.75)).toBeCloseTo(30);
  expect(60 - totalAt(4, 0.5)).toBeCloseTo(6);
});

it('keeps a zero class flat and each cubic monotone even for very uneven intervals', () => {
  const edges = [-5, 0, 0.001, 16, 20, 35];
  const frequencies = [3, 5, 0, 10, 2];
  const { curves, points } = trace('cumulativeFrequency', edges, frequencies);
  for (const [i, [, a, , b, , end]] of curves.entries()) {
    expect(points[i][1]).toBeGreaterThanOrEqual(a);
    expect(a).toBeGreaterThanOrEqual(b);
    expect(b).toBeGreaterThanOrEqual(end);
  }
  expect(points[2][1]).toEqual(points[3][1]);
  const polygon = trace('frequencyPolygon', edges, frequencies);
  expect(polygon.points[2][0]).toBeCloseTo(108 + (436 * 10.0005) / 60);
  expect(polygon.points[2][1]).toBeCloseTo(162);
});

it('draws an empty scale at the same extents as a grouped plot with no invented points', () => {
  const c = new SvgRecorder(600, 360, () => 0);
  const strokes = vi.spyOn(c, 'moveTo');
  const points = vi.spyOn(c, 'arc');
  const labels = vi.spyOn(c, 'fillText');
  drawStatistics(
    c,
    { h: 360, w: 600, x: 0, y: 0 },
    {
      kind: 'examGrid',
      x: { divisions: 10, label: 'Time', max: 220, min: 120, step: 20 },
      y: { divisions: 5, label: 'Frequency', max: 35, min: 0, step: 10 },
    },
    EXPORT_PAPER
  );
  expect(points).not.toHaveBeenCalled();
  expect(strokes).toHaveBeenCalledTimes(51 + 19);
  expect(strokes).toHaveBeenCalledWith(151.6, 54);
  expect(labels).toHaveBeenCalledWith('120', 108, 291);
  expect(labels).toHaveBeenCalledWith('220', 544, 291);
  expect(labels).toHaveBeenCalledWith('35', 98, 54);
  expect(labels).toHaveBeenCalledWith('Frequency', 300, 24);
  expect(labels).toHaveBeenCalledWith('Time', 300, 337);
});

function printed(svg: string) {
  return Array.from(svg.matchAll(/<text [^>]+>([^<]*)<\/text>/g), (m) => m[1]);
}

it('lets a student read the quartile from the grid (2017 Core P2 Q29)', () => {
  const svg = draw({
    axis: { divisions: 2, label: 'Hours', max: 60, min: 0, step: 10 },
    kind: 'box',
    values: [5, 15, 20, 40, 55],
  });
  expect(printed(svg)).toEqual([
    '0',
    '10',
    '20',
    '30',
    '40',
    '50',
    '60',
    'Hours',
  ]);
  expect(svg).toContain('<rect x="217" y="84"');
  expect(svg).toContain('stroke-dasharray=');
});

it('uses visual positions for both labelled and bare boxes', () => {
  const box: Statistics = { kind: 'box', positions: [5, 10, 20, 60, 85] };
  const svg = draw(box);
  expect(printed(svg)).toEqual([]);
  expect(svg).toContain('<rect x="104.8" y="84" width="244"');
  expect(
    printed(
      draw({
        ...box,
        axisLabel: 'Time (s)',
        labels: ['a', '12.1', '13.2', 'b', '18.1'],
      })
    )
  ).toEqual(['a', '12.1', '13.2', 'b', '18.1', 'Time (s)']);
});

it('keeps schematic labels at their ticks when they do not touch', () => {
  const svg = draw({
    kind: 'box',
    labels: ['a', '12.1', '13.2', 'b', 'c'],
    positions: [10, 22, 35, 60, 90],
  });
  expect(svg).toContain('<text x="226.8" y="292"');
});

it('hatches all exam bars together and prints only the supplied labels', () => {
  const svg = draw({
    bars: [
      { category: '23', height: 50, label: '12' },
      { category: '24', height: 100, label: 'k' },
      { category: '25', height: 0, label: '' },
    ],
    kind: 'examBars',
    xLabel: 'Books',
    yLabel: 'Students',
  });
  expect(printed(svg)).toEqual([
    '23',
    '12',
    '24',
    'k',
    '25',
    'Students',
    'Books',
  ]);
  expect(svg.match(/<clipPath /g)).toHaveLength(2);
  expect(svg).toContain('<text x="300" y="59"');
});

const angledCategory =
  /font-size="12"[^>]*>香港第一中學<\/text><\/g><text [^>]*>k<\/text>/;

it('turns only crowded category names, leaving the amounts and titles level', () => {
  const chart = (category: string) =>
    draw({
      bars: Array.from({ length: 24 }, () => ({
        category,
        height: 65,
        label: 'k',
      })),
      kind: 'examBars',
      xLabel: 'Schools',
      yLabel: 'Books',
    });
  expect(chart('A')).not.toContain('rotate(');
  const dense = chart('香港第一中學');
  expect(dense.match(/rotate\(-45 /g)).toHaveLength(24);
  expect(dense).toMatch(angledCategory);
  expect(printed(dense).slice(-2)).toEqual(['Books', 'Schools']);
});

it('joins the same running totals with straight segments on request', () => {
  const smooth = trace('cumulativeFrequency', [2, 5, 8, 11], [3, 4, 5]);
  const angular = trace('cumulativeFrequency', [2, 5, 8, 11], [3, 4, 5], true);
  expect(angular.points).toEqual(smooth.points);
  expect(angular.curves).toHaveLength(0);
});

it('prints native column headings and duplicates without an answer key', () => {
  const svg = draw({
    borderless: true,
    headings: { leaves: 'Leaves (units)', stem: 'Stem (tens)' },
    kind: 'stemLeaf',
    rows: [
      { leaves: '1 2 2 3', stem: '2' },
      { leaves: '', stem: '3' },
    ],
  });
  expect(printed(svg)).toEqual([
    'Stem (tens)',
    'Leaves (units)',
    '2',
    '1 2 2 3',
    '3',
    '',
  ]);
});

it('draws a shallow outline with its title at the end of the numbered scale', () => {
  const c = new SvgRecorder(600, 360, (_, s) => s.length * 10);
  const text = vi.spyOn(c, 'fillText');
  const edge = vi.spyOn(c, 'strokeRect');
  const fill = vi.spyOn(c, 'fillRect');
  drawStatistics(
    c,
    { h: 360, w: 600, x: 0, y: 0 },
    {
      axis: { divisions: 5, label: 'Age', max: 50, min: 10, step: 5 },
      boldBox: true,
      borderless: true,
      kind: 'box',
      noCaps: true,
      noFill: true,
      shallowBox: true,
      titleAtEnd: true,
      values: [15, 20, 25, 35, 45],
    },
    EXPORT_PAPER
  );
  expect(text).toHaveBeenCalledWith('Age', 558, 270);
  expect(edge.mock.calls).toEqual([[217, 120, 163.5, 60]]);
  expect(fill.mock.calls).toEqual([[0, 0, 600, 360]]);
});

it('narrows hatched exam bars without moving their centres', () => {
  const c = new SvgRecorder(600, 360, () => 10);
  const rectangles = vi.spyOn(c, 'rect');
  drawStatistics(
    c,
    { h: 360, w: 600, x: 0, y: 0 },
    {
      bars: [
        { category: 'A', height: 100, label: 'k' },
        { category: 'B', height: 50, label: '' },
      ],
      barWidth: 'narrow',
      darkHatch: true,
      denseHatch: true,
      kind: 'examBars',
      thickHatch: true,
      xLabel: '',
      yLabel: '',
    },
    EXPORT_PAPER
  );
  expect(rectangles).toHaveBeenCalledWith(146, 74, 52, 196);
  expect(rectangles).toHaveBeenCalledWith(402, 172, 52, 98);
});
