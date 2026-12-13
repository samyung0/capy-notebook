import { expect, it } from 'vitest';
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
    draw({ ...histogram, edges: [-1e6, 1e6], frequencies: [1] })
  ).toContain('>5e-7</text>');
  expect(
    draw({ ...histogram, edges: [999_999.999, 1e6], frequencies: [1e6] })
  ).toContain('>1000000000</text>');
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
