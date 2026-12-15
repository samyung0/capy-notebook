import { expect, it } from 'vitest';
import type { Figure } from './figure';
import { figureSvg, solidCardScale } from './paint';

it('sizes labels by the shorter card side up to the 2.5× cap', () => {
  expect(solidCardScale(300, 250)).toBe(1);
  expect(solidCardScale(720, 1080)).toBe(2);
  expect(solidCardScale(1100, 910)).toBe(2.5);
});

it('enlarges the label layout while preserving board pen sizes and the preview pixel floor', () => {
  const figure: Figure = {
    circle: null,
    discarded: [
      [
        [10, 5],
        [40, 5],
      ],
    ],
    dots: [[18, 20]],
    edges: [
      [
        [10, 40],
        [40, 40],
      ],
    ],
    hidden: [
      [
        [10, 20],
        [40, 20],
      ],
    ],
    marks: [
      { id: 'edge', label: { at: [26, 10], text: '6 cm' }, type: 'length' },
    ],
    names: [],
  };
  const svg = figureSvg(
    figure,
    { ink: '#000', quiet: '#1d1d1f' },
    [30, 20],
    1.5,
    2
  );
  expect(svg).toContain('transform="translate(30 20) scale(2)"');
  expect(svg).toContain('stroke-width="0.75" stroke-dasharray="3 2.5"');
  expect(svg).toContain('stroke-width="0.8" stroke-dasharray="0.5 2.5"');
  expect(svg).toContain('stroke-width="1"');
  expect(svg).toContain('r="1.5"');
  expect(svg).toContain('font-size="13"');
  expect(svg).toContain('fill="#1d1d1f" stroke="none">6 cm</text>');
});
