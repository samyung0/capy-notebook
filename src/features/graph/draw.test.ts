import { describe, expect, it } from 'vitest';
import { wrapLabel } from './draw';
import type { GraphElement } from './model';
import { curveRegions } from './regions';
import { graphSvg, type Measure } from './svg';

/** Arial-ish widths: half the font size a character. */
const measure: Measure = (font, text) =>
  text.length * Number.parseFloat(font) * 0.5;

const point = (id: string, coords: [number, number]): GraphElement => ({
  coords,
  hidden: true,
  id,
  type: 'point',
});

/** The SVG of a 200 px square showing -2.5 to 2.5 (40 px a unit, the origin
 * at (100, 100)), with no axes or grid: only the elements' ink. */
const drawn = (...elements: GraphElement[]) =>
  graphSvg(
    {
      board: { axis: false, bbox: [-2.5, 2.5, 2.5, -2.5], grid: false },
      elements,
      height: 200,
      width: 200,
    },
    measure
  );

const formula = (latex: string) => ({
  id: 'f',
  latex,
  type: 'expression' as const,
});

const PATH_GAPS = /[ML ]/;
/** A path's points: its moves and lines are number pairs. */
const pointsOf = (path: string): [number, number][] => {
  const numbers = path.split(PATH_GAPS).filter(Boolean).map(Number);
  return numbers.flatMap((x, i) =>
    i % 2 ? [] : [[x, numbers[i + 1]] as [number, number]]
  );
};

/** The ink's path data, stroked or filled. */
const ink = (svg: string) =>
  [...svg.matchAll(/<path d="([^"]+)"[^>]*(?:stroke|fill)="#000"/g)].map(
    (match) => match[1]
  );

describe('each element kind draws its path', () => {
  it('a point is a dot and its name sits beside it', () => {
    const svg = drawn({ coords: [0, 0], id: 'a', name: 'A', type: 'point' });
    expect(ink(svg)).toEqual([
      'M104.5 100A4.5 4.5 0 0 1 95.5 100A4.5 4.5 0 0 1 104.5 100',
    ]);
    expect(svg).toContain('x="106" y="96"');
    expect(svg).toContain('>A</text>');
  });

  it('a function runs across the view, a straight one thinned to its ends', () => {
    expect(ink(drawn(formula('y=x')))).toEqual(['M0 200L200 0']);
    const parabola = ink(drawn(formula('f\\left(x\\right)=x^{2}')));
    expect(parabola).toHaveLength(1);
    expect(parabola[0].split(' ').length).toBeGreaterThan(40);
  });

  it('a function with a restriction draws only over it, and breaks at an asymptote', () => {
    expect(
      ink(drawn(formula('y=1\\left\\lbrace 0\\le x\\le 2\\right\\rbrace')))
    ).toEqual(['M100 60L180 60']);
    const [hyperbola] = ink(drawn(formula('\\frac{1}{x}')));
    expect(hyperbola.match(/M/g)).toHaveLength(2);
  });

  // Epo 2026-11-18: any other equation in x and y is an implicit curve.
  it('an equation in x and y draws where it holds, edge to edge', () => {
    const lines = ink(drawn(formula('x^{2}-y^{2}=0'))).flatMap(pointsOf);
    // Both diagonals, every point on one of them, out to the corners.
    for (const [x, y] of lines)
      expect(Math.abs(Math.abs(x - 100) - Math.abs(y - 100))).toBeLessThan(1);
    expect(lines.some(([x, y]) => x < 2 && y < 2)).toBe(true);
    expect(lines.some(([x, y]) => x < 2 && y > 198)).toBe(true);
    expect(lines.some(([x, y]) => x > 198 && y < 2)).toBe(true);
    expect(lines.some(([x, y]) => x > 198 && y > 198)).toBe(true);
  });

  it('a circle typed as an equation is a closed loop of radius 2', () => {
    const paths = ink(drawn(formula('x^2+y^2=4')));
    expect(paths).toHaveLength(1);
    const loop = pointsOf(paths[0]);
    expect(loop.length).toBeGreaterThan(40);
    expect(loop[0]).toEqual(loop.at(-1));
    for (const [x, y] of loop)
      expect(Math.hypot(x - 100, y - 100)).toBeCloseTo(80, 0);
  });

  it('an equation draws no line across a pole', () => {
    // x / (y − 0.03) = 1 is the line x = y − 0.03, its pole the line y = 0.03.
    const drawnPoints = ink(drawn(formula('\\frac{x}{y-0.03}=1'))).flatMap(
      pointsOf
    );
    expect(drawnPoints.length).toBeGreaterThan(0);
    for (const [x, y] of drawnPoints)
      expect(Math.abs(x - 100 - (100 - y) + 1.2)).toBeLessThan(1);
  });

  it('a line crosses the whole frame, a segment stops at its points', () => {
    const ends = [point('a', [0, 0]), point('b', [1, 1])];
    expect(
      ink(drawn(...ends, { id: 'l', points: ['a', 'b'], type: 'line' }))
    ).toEqual(['M-1 201L201 -1']);
    expect(
      ink(drawn(...ends, { id: 's', points: ['a', 'b'], type: 'segment' }))
    ).toEqual(['M100 100L140 60']);
  });

  it('a segment carries its equal-side marks and its arrowhead', () => {
    const ends = [point('a', [0, 0]), point('b', [2, 0])];
    const [stroke, marks] = ink(
      drawn(...ends, { id: 's', points: ['a', 'b'], ticks: 2, type: 'segment' })
    );
    expect(stroke).toBe('M100 100L180 100');
    expect(marks).toBe('M137.5 95L137.5 105M142.5 95L142.5 105');
    const [shaft, head] = ink(
      drawn(...ends, {
        arrow: true,
        id: 's',
        points: ['a', 'b'],
        type: 'segment',
      })
    );
    expect(shaft).toBe('M100 100L174.6 100');
    expect(head).toBe('M180 100L169.2 105.2 169.2 94.8Z');
  });

  it('a circle, an arc and a sector go round their centre', () => {
    const o = point('o', [0, 0]);
    const p = point('p', [1, 0]);
    const q = point('q', [0, 1]);
    expect(
      ink(drawn(o, { center: 'o', id: 'c', radius: 1, type: 'circle' }))
    ).toEqual(['M140 100A40 40 0 0 1 60 100A40 40 0 0 1 140 100']);
    // Counterclockwise from p round to q: a quarter, up on the screen.
    expect(
      ink(
        drawn(o, p, q, {
          center: 'o',
          id: 'a',
          points: ['p', 'q'],
          type: 'arc',
        })
      )
    ).toEqual(['M140 100A40 40 0 0 0 100 60']);
    const svg = drawn(o, p, q, {
      center: 'o',
      id: 's',
      points: ['q', 'p'],
      shade: true,
      type: 'sector',
    });
    expect(ink(svg)).toEqual([
      'M100 100L100 60A40 40 0 1 0 140 100Z',
      'M100 100L100 60A40 40 0 1 0 140 100Z',
    ]);
    expect(svg).toContain('fill-opacity="0.15"');
    // Swapped ends (Epo 2026-12-05): the other way round the same circle,
    // the first point's, though the second lies off it.
    const far = point('f', [0, 2]);
    expect(
      ink(
        drawn(o, p, far, {
          center: 'o',
          clockwise: true,
          id: 'a',
          points: ['p', 'f'],
          type: 'arc',
        })
      )
    ).toEqual(['M100 60A40 40 0 1 0 140 100']);
  });

  it('an angle draws its arc, or its square at 90°, with its label inside', () => {
    const corner = [point('a', [1, 0]), point('o', [0, 0]), point('b', [0, 1])];
    const square = drawn(...corner, {
      id: 'r',
      label: '90°',
      points: ['a', 'o', 'b'],
      type: 'angle',
    });
    expect(ink(square)).toEqual(['M116.8 100L116.8 83.2 100 83.2']);
    expect(square).toContain('>90°</text>');
    const acute = drawn(
      point('a', [1, 0]),
      point('o', [0, 0]),
      point('b', [1, 1]),
      { id: 't', points: ['a', 'o', 'b'], type: 'angle' }
    );
    expect(ink(acute)).toEqual(['M124 100A24 24 0 0 0 117 83']);
  });

  it('squares an angle a ruled point leaves a ten-thousandth off 90°, not 89°', () => {
    const angle = (b: [number, number]) =>
      ink(
        drawn(point('a', [1, 0]), point('o', [0, 0]), point('b', b), {
          id: 'r',
          points: ['a', 'o', 'b'],
          type: 'angle',
        })
      );
    expect(angle([0.0001, 1])).toEqual(['M116.8 100L116.8 83.2 100 83.2']);
    expect(angle([Math.tan(Math.PI / 180), 1])[0]).toContain('A24 24');
  });

  it('a measured angle shows its size, its arcs and the reflex way round (Epo 2026-12-05)', () => {
    const corner = [point('a', [1, 0]), point('o', [0, 0]), point('b', [1, 1])];
    const angle = {
      id: 't',
      measure: true,
      points: ['a', 'o', 'b'] as [string, string, string],
      type: 'angle' as const,
    };
    const larger = drawn(...corner, {
      ...angle,
      arcScale: 2,
      labelDistance: 0.5,
    });
    expect(ink(larger)[0]).toContain('A48 48');
    expect(larger).toContain('x="135.5" y="85.3"');
    const twice = drawn(...corner, { ...angle, arcs: 2 });
    expect(ink(twice)).toEqual([
      'M124 100A24 24 0 0 0 117 83M128 100A28 28 0 0 0 119.8 80.2',
    ]);
    expect(twice).toContain('>45°</text>');
    const reflex = drawn(...corner, { ...angle, reflex: true });
    expect(ink(reflex)).toEqual(['M124 100A24 24 0 1 1 117 83']);
    // Its size sits outside, on the long way round.
    expect(reflex).toContain('x="64.5" y="114.7"');
    expect(reflex).toContain('>315°</text>');
  });

  it('a segment shows its length or its text, and a dotless point only its name', () => {
    const ends = [point('a', [0, 0]), point('b', [2, 0])];
    const segment = {
      id: 's',
      points: ['a', 'b'] as [string, string],
      type: 'segment' as const,
    };
    expect(drawn(...ends, { ...segment, measure: true })).toContain(
      '>2</text>'
    );
    expect(drawn(...ends, { ...segment, label: '14 cm' })).toContain(
      '>14 cm</text>'
    );
    const vertex = drawn({
      coords: [0, 0],
      dotless: true,
      id: 'a',
      name: 'A',
      type: 'point',
    });
    expect(ink(vertex)).toEqual([]);
    expect(vertex).toContain('>A</text>');
  });

  it('a polygon closes, shaded when asked', () => {
    const corners = [
      point('a', [0, 0]),
      point('b', [1, 0]),
      point('c', [0, 1]),
    ];
    const svg = drawn(...corners, {
      id: 'p',
      points: ['a', 'b', 'c'],
      shade: true,
      type: 'polygon',
    });
    expect(ink(svg)).toEqual([
      'M100 100L140 100 100 60Z',
      'M100 100L140 100 100 60Z',
    ]);
    expect(svg).toContain('fill-opacity="0.15"');
  });

  it('a label is text centred on its point, wrapped and haloed', () => {
    const svg = drawn({ coords: [0, 0], id: 't', text: 'Label', type: 'text' });
    expect(svg).toContain(
      '<text x="100" y="100" font-family="Arial, sans-serif" font-size="15" text-anchor="middle" dominant-baseline="central" stroke="#fff"'
    );
    const long = drawn({
      coords: [0, 0],
      id: 't',
      // 7.5 px a character: 26 fit the 200 px line.
      text: 'Surface area to volume ratio falls as cells grow',
      type: 'text',
    });
    expect([...long.matchAll(/<text /g)]).toHaveLength(2);
  });

  it('the plane’s marks: a vector, a curve, an ellipse', () => {
    expect(
      ink(
        drawn({
          arrow: true,
          coords: [
            [0, 0],
            [2, 0],
          ],
          id: 'v',
          type: 'polyline',
        })
      )
    ).toEqual(['M100 100L174.6 100', 'M180 100L169.2 105.2 169.2 94.8Z']);
    const [curve] = ink(
      drawn({
        coords: [
          [0, 0],
          [1, 1],
          [2, 0],
        ],
        id: 'c',
        type: 'curve',
      })
    );
    expect(curve.match(/C/g)).toHaveLength(2);
    expect(
      ink(drawn({ center: [0, 0], id: 'e', radii: [2, 1], type: 'ellipse' }))
    ).toEqual(['M180 100A80 40 0 0 1 20 100A80 40 0 0 1 180 100']);
  });

  it('a formula waits for its layout without failing', () => {
    expect(() =>
      drawn({ coords: [0, 0], id: 'f', latex: '\\frac12', type: 'formula' })
    ).not.toThrow();
  });

  it('a hidden element draws nothing, a dashed one dashes', () => {
    expect(ink(drawn({ ...formula('y=x'), hidden: true }))).toEqual([]);
    expect(drawn({ ...formula('y=x'), dash: true })).toContain(
      'stroke-dasharray="7 5"'
    );
  });
});

const NUMBER_ON_LEFT_EDGE = /<text x="4" y="40"[^>]*>58<\/text>/;
const NUMBER_ON_BOTTOM_EDGE = /<text x="160" y="192"[^>]*>108<\/text>/;

// Epo 2026-11-18 ("do what other apps do"): an axis out of view leaves its
// numbers on the edge it left by, as Desmos does.
it('draws the grid and numbered axes, numbers kept on the edge', () => {
  const board = (bbox: [number, number, number, number]) =>
    graphSvg(
      {
        board: { axis: true, bbox, grid: true },
        elements: [],
        height: 200,
        width: 200,
      },
      measure
    );
  const centred = board([-5, 5, 5, -5]);
  expect(centred).toContain('>4</text>');
  expect(centred).toContain('>–4</text>');
  // x 100…110, y 50…60: both axes are out of view, below and to the left;
  // the y numbers sit on the left edge, the x numbers on the bottom.
  const away = board([100, 60, 110, 50]);
  expect(away).toMatch(NUMBER_ON_LEFT_EDGE);
  expect(away).toMatch(NUMBER_ON_BOTTOM_EDGE);
});

it('wraps labels at word breaks, splitting words wider than a line', () => {
  // 10px per character: 20 characters fit the 200px line.
  const width = (line: string) => line.length * 10;
  expect(wrapLabel('Surface area : volume ratio (per µm)', width)).toEqual([
    'Surface area :',
    'volume ratio (per',
    'µm)',
  ]);
  expect(
    wrapLabel('表面積與體積之比隨細胞邊長增加而迅速下降並趨近於零', width)
  ).toEqual(['表面積與體積之比隨細胞邊長增加而迅速下降', '並趨近於零']);
  expect(wrapLabel('short', width)).toEqual(['short']);
});

describe('exam notation', () => {
  const a = point('A', [-1, 0]);
  const b = point('B', [1, 0]);
  it('ends a dimension at both points and its leader just before the label', () => {
    const svg = drawn(a, b, {
      arrow: 'both',
      id: 's',
      label: '14 cm',
      labelOffset: [0, -20],
      leader: true,
      points: ['A', 'B'],
      type: 'segment',
    });
    expect(ink(svg)).toEqual([
      'M65.4 100L134.6 100',
      'M140 100L129.2 105.2 129.2 94.8Z',
      'M60 100L70.8 94.8 70.8 105.2Z',
      'M100 100L100 76.5',
    ]);
  });

  it('keeps parallel chevrons aligned when the endpoints are reversed', () => {
    const side = (points: [string, string]) =>
      drawn(a, b, {
        dash: 'dotted',
        id: 's',
        parallel: 2,
        points,
        type: 'segment',
        weight: 3,
      });
    const forward = side(['A', 'B']);
    expect(forward).toContain('stroke-dasharray="1 5"');
    expect(forward).toContain('stroke-width="3"');
    expect(ink(forward)[1]).toBe(
      'M94 105L100 100 94 95M100 105L106 100 100 95'
    );
    expect(ink(side(['B', 'A']))[1]).toBe(ink(forward)[1]);
    expect(
      drawn({
        coords: [0, 0],
        id: 'p',
        labelOffset: [18, -6],
        name: 'P',
        type: 'point',
      })
    ).toContain('x="124" y="90"');
  });
  it('clips hatching to the two arcs of a crescent without stroking chords', () => {
    const cap = {
      center: 'O',
      clockwise: true,
      fillTo: 'inner',
      hatch: true,
      id: 'cap',
      points: ['A', 'B'],
      type: 'arc',
    } as const;
    const crescent = (x: number) =>
      drawn(
        a,
        b,
        point('O', [0, 0]),
        point('P', [x, -0.75]),
        { ...cap, points: ['A', 'B'] },
        { center: 'P', id: 'inner', points: ['B', 'A'], type: 'arc' }
      );
    const svg = crescent(0);
    expect(svg).toContain(
      '<path d="M140 100A40 40 0 0 0 60 100A50 50 0 0 1 140 100Z"/></clipPath>'
    );
    expect(svg).toContain('stroke-opacity="0.65"');
    expect(ink(svg).filter((path) => path.includes('A'))).toEqual([
      'M140 100A40 40 0 0 0 60 100',
      'M140 100A50 50 0 0 0 60 100',
    ]);
    expect(crescent(0.5)).not.toContain('stroke-opacity="0.65"');
  });
  it('hatches the annular sector in one connected path without false chords', () => {
    const region = (hidden = false) =>
      drawn(
        point('o', [0, 0]),
        point('a', [2, 0]),
        point('b', [0, 2]),
        point('c', [0, 1]),
        point('d', [1, 0]),
        {
          center: 'o',
          clockwise: true,
          fillTo: ['da', 'inner', 'cb'],
          hatch: true,
          id: 'outer',
          points: ['b', 'a'],
          type: 'arc',
        },
        { center: 'o', id: 'inner', points: ['d', 'c'], type: 'arc' },
        { hidden, id: 'da', points: ['d', 'a'], type: 'segment' },
        { id: 'cb', points: ['c', 'b'], type: 'segment' }
      );
    expect(region()).toContain(
      'M180 100A80 80 0 0 0 100 20L100 60A40 40 0 0 1 140 100L180 100Z'
    );
    expect(region(true)).not.toContain('stroke-opacity="0.65"');
  });
  const frame = { h: 200, w: 200, x: 0, y: 0 };
  const view = { left: -2.5, ppuX: 40, ppuY: 40, top: 2.5 };
  it('intersects function domains and splits at a gap in either boundary', () => {
    const row = {
      ...formula('y=1'),
      fillRange: [-2, 2] as [number, number],
      fillTo: 'other',
    };
    const other = { ...formula('1/x'), id: 'other' };
    const parts = curveRegions(row, other, frame, view);
    expect(parts).toHaveLength(2);
    expect(parts[0].every(([x]) => x < 0)).toBe(true);
    expect(parts[1].every(([x]) => x > 0)).toBe(true);
    expect(curveRegions(row, undefined, frame, view)).toEqual([]);
    expect(curveRegions(row, { ...other, hidden: true }, frame, view)).toEqual(
      []
    );
    const [overlap] = curveRegions(
      row,
      { ...other, latex: 'y=2\\left\\lbrace 0\\le x\\le 1\\right\\rbrace' },
      frame,
      view
    );
    expect(overlap[0]).toEqual([0, 1]);
    expect(overlap.at(-1)).toEqual([0, 2]);
    expect(Math.max(...overlap.map(([x]) => x))).toBe(1);
    const [toAxis] = curveRegions(
      { ...formula('y=x^2'), fillRange: [0, 2] },
      undefined,
      frame,
      view
    );
    expect(toAxis.slice(-2)).toEqual([
      [2, 0],
      [0, 0],
    ]);
  });
});
