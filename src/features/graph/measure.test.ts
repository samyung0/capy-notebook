import { describe, expect, it } from 'vitest';
import {
  angleDegrees,
  angleLabel,
  degreesText,
  nudgedLabel,
  offsetLabel,
  segmentLabel,
} from './measure';

describe('measured labels (Epo 2026-12-05, L1)', () => {
  it('reads an angle under 180°, or the reflex one round the other way', () => {
    expect(angleDegrees([1, 0], [0, 0], [0, 1])).toBeCloseTo(90);
    expect(angleDegrees([0, 1], [0, 0], [1, 0])).toBeCloseTo(90);
    expect(angleDegrees([1, 0], [0, 0], [1, 1], true)).toBeCloseTo(315);
  });

  it('writes sizes to a tenth and lengths to a hundredth, no trailing zeros', () => {
    expect(degreesText(60)).toBe('60°');
    expect(degreesText(37.54)).toBe('37.5°');
    const points = new Map([
      ['a', [0, 0] as [number, number]],
      ['b', [2, 3] as [number, number]],
    ]);
    expect(
      segmentLabel(
        { id: 's', measure: true, points: ['a', 'b'], type: 'segment' },
        points
      )
    ).toBe('3.61');
  });

  it('draws the typed text unless the size is measured', () => {
    const points = new Map<string, [number, number]>([
      ['a', [1, 0]],
      ['o', [0, 0]],
      ['b', [0, 1]],
    ]);
    const angle = {
      id: 't',
      label: 'x',
      points: ['a', 'o', 'b'] as [string, string, string],
      type: 'angle' as const,
    };
    expect(angleLabel(angle, points)).toBe('x');
    expect(angleLabel({ ...angle, measure: true }, points)).toBe('90°');
  });
});

it('moves labels in drawing pixels, bounds each offset and releases it at the origin', () => {
  const offset = nudgedLabel([511, -510], [4, -4]);
  expect(offset).toEqual([512, -512]);
  expect(offsetLabel({ labelOffset: [-15, 10] }, 50, 80)).toEqual({
    x: 35,
    y: 90,
  });
  expect(nudgedLabel(offset, [-512, 512])).toBeUndefined();
  expect(offsetLabel({}, 50, 80)).toEqual({ x: 50, y: 80 });
});
