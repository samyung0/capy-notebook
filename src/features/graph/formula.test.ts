import katex from 'katex';
import { describe, expect, it } from 'vitest';
import {
  type BoxStyle,
  boxSteps,
  dashes,
  lineStep,
  type ReplayContext,
  replay,
} from './formula';
import { formulaOptions } from './katexOptions';

const INK = 'rgb(0, 0, 0)';
const box = { h: 10, w: 20, x: 0, y: 0 };

/** A computed style with no background or border but `set`. */
function style(set: Partial<BoxStyle>): BoxStyle {
  const none = { Color: INK, Style: 'none', Width: '0px' };
  const sides = Object.fromEntries(
    ['Top', 'Right', 'Bottom', 'Left'].flatMap((side) =>
      Object.entries(none).map(([key, value]) => [`border${side}${key}`, value])
    )
  );
  return { backgroundColor: 'rgba(0, 0, 0, 0)', ...sides, ...set } as BoxStyle;
}

const solid = (color = INK): Partial<BoxStyle> =>
  Object.fromEntries(
    ['Top', 'Right', 'Bottom', 'Left'].flatMap((side) => [
      [`border${side}Color`, color],
      [`border${side}Style`, 'solid'],
      [`border${side}Width`, '1px'],
    ])
  );

describe('boxSteps', () => {
  it("draws a \\boxed outline's four sides, the sides between top and bottom", () => {
    expect(boxSteps(style(solid()), box)).toEqual([
      { color: INK, h: 1, kind: 'rule', w: 20, x: 0, y: 0 },
      { color: INK, h: 1, kind: 'rule', w: 20, x: 0, y: 9 },
      { color: INK, h: 8, kind: 'rule', w: 1, x: 0, y: 1 },
      { color: INK, h: 8, kind: 'rule', w: 1, x: 19, y: 1 },
    ]);
  });

  it("fills a \\colorbox's background under its border", () => {
    const steps = boxSteps(
      style({
        backgroundColor: 'rgb(255, 255, 0)',
        ...solid('rgb(0, 0, 255)'),
      }),
      box
    );
    expect(steps[0]).toEqual({
      color: 'rgb(255, 255, 0)',
      kind: 'rule',
      ...box,
    });
    expect(steps.slice(1)).toMatchObject(
      new Array(4).fill({ color: 'rgb(0, 0, 255)' })
    );
  });

  it("draws an array's dashed column rule as dashes down it", () => {
    const rule = { h: 30, w: 1, x: 7, y: 2 };
    const steps = boxSteps(
      style({
        borderRightColor: INK,
        borderRightStyle: 'dashed',
        borderRightWidth: '1px',
      }),
      rule
    );
    expect(steps).toHaveLength(6);
    expect(steps[0]).toEqual({
      color: INK,
      h: 3,
      kind: 'rule',
      w: 1,
      x: 7,
      y: 2,
    });
    expect(steps.at(-1)).toMatchObject({ h: 3, y: 29 });
  });
});

describe('dashes', () => {
  it('begins and ends a side with a dash', () => {
    const run = dashes(30, 1);
    expect(run).toHaveLength(6);
    expect(run[0]).toEqual([0, 3]);
    expect(run[1][0]).toBeCloseTo(5.4);
    expect(run[5][0] + run[5][1]).toBeCloseTo(30);
  });

  it('keeps a side too short for two dashes whole', () => {
    expect(dashes(4, 1)).toEqual([[0, 4]]);
  });
});

describe('lineStep', () => {
  it("places a \\cancel stroke's ends in the SVG's box", () => {
    expect(
      lineStep({ x1: '0', x2: '100%', y1: '100%', y2: '0' }, 1.1, INK, {
        h: 4,
        w: 10,
        x: 5,
        y: 2,
      })
    ).toEqual({
      color: INK,
      kind: 'line',
      width: 1.1,
      x1: 5,
      x2: 15,
      y1: 6,
      y2: 2,
    });
  });

  it('is replayed as a stroke', () => {
    const calls: unknown[][] = [];
    const ctx = new Proxy(
      {},
      {
        get:
          (_, name) =>
          (...args: unknown[]) =>
            calls.push([name, ...args]),
        set: (_, name, value) => {
          calls.push([name, value]);
          return true;
        },
      }
    ) as ReplayContext;
    replay(ctx, {
      h: 4,
      steps: [
        { color: INK, kind: 'line', width: 1.1, x1: 5, x2: 15, y1: 6, y2: 2 },
      ],
      w: 10,
    });
    expect(calls).toEqual(
      expect.arrayContaining([
        ['strokeStyle', INK],
        ['lineWidth', 1.1],
        ['moveTo', 5, 6],
        ['lineTo', 15, 2],
        ['stroke'],
      ])
    );
  });
});

describe("KaTeX's markup the walker reads", () => {
  it.each([
    ['\\boxed{x}', 'border-style:solid;border-width:0.04em'],
    ['\\begin{array}{|c:c|}a&b\\end{array}', 'border-right-style:dashed'],
    ['\\begin{array}{|c|}a\\end{array}', 'border-right-style:solid'],
    ['\\colorbox{red}{x}', 'background-color:red'],
    ['\\cancel{x}', '<line x1="0" y1="100%" x2="100%" y2="0"'],
  ])('%s', (tex, markup) => {
    expect(katex.renderToString(tex, formulaOptions())).toContain(markup);
  });
});
