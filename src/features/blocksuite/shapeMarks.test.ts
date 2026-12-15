import { describe, expect, it } from 'vitest';
import type { GraphElement } from '@/features/graph/model';
import {
  isShapeMark,
  markOfGraph,
  marksBox,
  marksToGraph,
  markTypeOf,
  outlineElement,
  outlineOf,
  placeAt,
  readyPlaces,
  SHAPE_TOOLS,
  type ShapeMark,
  takesMarks,
} from './shapeMarks';

const circle = outlineOf({
  h: 104,
  shapeType: 'ellipse',
  strokeWidth: 4,
  w: 104,
});
const triangle = outlineOf({
  h: 104,
  shapeType: 'triangle',
  strokeWidth: 4,
  w: 204,
});

describe('outlines (Epo 2026-12-06, N1)', () => {
  it('sits inside the box by half the stroke, as BlockSuite draws the shape', () => {
    expect(circle).toMatchObject({ kind: 'circle', r: 50, size: [100, 100] });
    expect(triangle.size).toEqual([200, 100]);
  });

  it("letters a polygon's corners from the bottom left, as textbooks do", () => {
    expect(triangle).toMatchObject({
      corners: [
        [-100, -50],
        [100, -50],
        [0, 50],
      ],
    });
    expect(readyPlaces('triangle', 3).map(({ id }) => id)).toEqual([
      'triangle-0',
      'triangle-1',
      'triangle-2',
    ]);
    expect(readyPlaces('ellipse', 0)).toEqual([
      { at: 'centre', id: 'ellipse-o' },
    ]);
  });

  it("reads a polygon's own corners, in mark order (F1)", () => {
    const own = outlineOf({
      corners: [
        [0, 1],
        [1, 1],
        [1, 0],
      ],
      h: 100,
      shapeType: 'polygon',
      strokeWidth: 0,
      w: 100,
    });
    expect(own).toMatchObject({
      corners: [
        [-50, -50],
        [50, -50],
        [50, 50],
      ],
    });
    expect(outlineElement('polygon', own)).toEqual({
      hidden: true,
      id: 'polygon-outline',
      points: ['polygon-0', 'polygon-1', 'polygon-2'],
      type: 'polygon',
    });
  });

  it('makes marks on the type a `polygon` came from, while its corners number it', () => {
    const square = [
      [0, 1],
      [1, 1],
      [1, 0],
      [0, 0],
    ];
    expect(
      markTypeOf({ corners: square, from: 'rect', shapeType: 'polygon' })
    ).toBe('rect');
    expect(markTypeOf({ corners: square, shapeType: 'polygon' })).toBe(
      'polygon'
    );
    expect(
      markTypeOf({ corners: square, from: 'triangle', shapeType: 'polygon' })
    ).toBe('polygon');
  });

  it('draws a stretched circle round, as wide as its mean side', () => {
    const stretched = outlineOf({
      h: 100,
      shapeType: 'ellipse',
      strokeWidth: 0,
      w: 300,
    });
    expect(stretched).toMatchObject({
      r: 100,
      size: [300, 100],
      span: [200, 200],
    });
  });

  it('takes no marks on a rounded rectangle', () => {
    expect(takesMarks({ radius: 0, shapeType: 'rect' })).toBe(true);
    expect(takesMarks({ radius: 0.1, shapeType: 'rect' })).toBe(false);
    expect(takesMarks({ radius: 0, shapeType: 'ellipse' })).toBe(true);
  });
});

describe('places', () => {
  it('puts a point round a circle by its angle', () => {
    expect(placeAt(circle, 90)).toEqual([0, 50]);
    expect(placeAt(circle, 'centre')).toEqual([0, 0]);
  });

  it("puts a point on a polygon's side by its share, a whole number a corner", () => {
    expect(placeAt(triangle, 0.5)).toEqual([0, -50]);
    expect(placeAt(triangle, 2)).toEqual([0, 50]);
    expect(placeAt(triangle, 'centre')).toBeNull();
    expect(placeAt(triangle, 3)).toBeNull();
  });

  it('puts any other point at its shares of the box (F1)', () => {
    expect(placeAt(triangle, [0.25, -1])).toEqual([50, -100]);
  });
});

describe('marks as the editor sees them', () => {
  const marks: ShapeMark[] = [
    {
      at: 'centre',
      id: 'ellipse-o',
      name: 'O',
      shape: 'ellipse',
      type: 'point',
    },
    { at: 180, id: 'a', name: 'A', shape: 'ellipse', type: 'point' },
    {
      id: 's',
      points: ['ellipse-o', 'a'],
      shape: 'ellipse',
      type: 'segment',
    },
    {
      coords: [0.25, -0.5],
      id: 't',
      shape: 'ellipse',
      text: 'r',
      type: 'text',
    },
    // Made on a triangle before the shape became a circle: kept, not shown.
    { at: 1, id: 'p', shape: 'triangle', type: 'point' },
    // Standing on a point that is gone: left out.
    { id: 'g', points: ['a', 'gone'], shape: 'ellipse', type: 'segment' },
  ];

  it("puts points on the outline, standing on it, and labels on the box's shares", () => {
    expect(marksToGraph(marks, 'ellipse', circle)).toEqual([
      { coords: [0, 0], id: 'ellipse-o', name: 'O', type: 'point' },
      {
        coords: [-50, 0],
        id: 'a',
        name: 'A',
        rule: { kind: 'on', of: 'ellipse-outline', t: 180 },
        type: 'point',
      },
      { coords: [25, -50], id: 't', text: 'r', type: 'text' },
      { id: 's', points: ['ellipse-o', 'a'], type: 'segment' },
    ]);
  });

  it('draws what stands on a corner not stored, the corner hidden', () => {
    const segment: ShapeMark = {
      id: 's',
      points: ['triangle-0', 'd'],
      shape: 'triangle',
      type: 'segment',
    };
    expect(
      marksToGraph(
        [{ at: 0.5, id: 'd', shape: 'triangle', type: 'point' }, segment],
        'triangle',
        triangle
      )
    ).toEqual([
      { coords: [-100, -50], hidden: true, id: 'triangle-0', type: 'point' },
      {
        coords: [0, -50],
        id: 'd',
        rule: { kind: 'on', of: 'triangle-outline', t: 0.5 },
        type: 'point',
      },
      { id: 's', points: ['triangle-0', 'd'], type: 'segment' },
    ]);
  });

  it('stores a point on the outline at its place, any other at its shares, a centre at its own', () => {
    const on: GraphElement = {
      coords: [0, 50],
      id: 'a',
      name: 'A',
      rule: { kind: 'on', of: 'ellipse-outline', t: 450 },
      type: 'point',
    };
    expect(markOfGraph(on, 'ellipse', circle)).toEqual({
      at: 90,
      id: 'a',
      name: 'A',
      shape: 'ellipse',
      type: 'point',
    });
    const free: GraphElement = {
      coords: [0, 70],
      id: 'b',
      rule: { kind: 'on', of: 's', t: 0.5 },
      type: 'point',
    };
    expect(markOfGraph(free, 'ellipse', circle)).toEqual({
      at: [0, 0.7],
      id: 'b',
      rule: { kind: 'on', of: 's', t: 0.5 },
      shape: 'ellipse',
      type: 'point',
    });
    const centre: GraphElement = {
      coords: [3, 4],
      id: 'ellipse-o',
      name: 'O',
      type: 'point',
    };
    expect(markOfGraph(centre, 'ellipse', circle)).toMatchObject({
      at: 'centre',
    });
    expect(
      markOfGraph(
        {
          coords: [
            [0, 0],
            [1, 1],
          ],
          id: 'l',
          type: 'polyline',
        } as never,
        'ellipse',
        circle
      )
    ).toBeNull();
  });

  it("keeps an added circle's radius as a share of the box's mean side", () => {
    const added: GraphElement = {
      center: 'ellipse-o',
      id: 'c',
      radius: 25,
      type: 'circle',
    };
    const stored = markOfGraph(added, 'ellipse', circle);
    expect(stored).toMatchObject({ radius: 0.25, shape: 'ellipse' });
    expect(
      marksToGraph(stored ? [stored] : [], 'ellipse', circle).at(-1)
    ).toEqual(added);
  });
});

it("offers the mock's row of tools, none making a mark a shape can't store (board 10)", () => {
  expect(SHAPE_TOOLS).toEqual([
    'select',
    'point',
    'segment',
    'shape',
    'polygon',
    'circle',
    'arc',
    'sector',
    'angle',
    'label',
    'erase',
  ]);
});

describe('the board rules', () => {
  it('takes what the editor stores', () => {
    expect(
      isShapeMark({ at: 359.5, id: 'a', shape: 'ellipse', type: 'point' })
    ).toBe(true);
    expect(
      isShapeMark({
        center: 'ellipse-o',
        id: 'arc',
        points: ['a', 'b'],
        shape: 'ellipse',
        type: 'arc',
      })
    ).toBe(true);
    expect(
      isShapeMark({
        id: 'n',
        measure: true,
        points: ['triangle-1', 'triangle-0', 'triangle-2'],
        shape: 'triangle',
        type: 'angle',
      })
    ).toBe(true);
  });

  it('takes an arc on any circle, a free point by its shares, added shapes (F1)', () => {
    for (const mark of [
      {
        center: 'rect-0',
        id: 'arc',
        points: ['rect-1', 'rect-2'],
        shape: 'rect',
        type: 'arc',
      },
      { at: [1.5, -0.2], id: 'f', shape: 'polygon', type: 'point' },
      { center: 'rect-0', id: 'c', radius: 0.3, shape: 'rect', type: 'circle' },
      {
        id: 'q',
        points: ['rect-0', 'rect-1', 'f'],
        shape: 'rect',
        type: 'polygon',
      },
    ])
      expect(isShapeMark(mark)).toBe(true);
  });

  it('refuses a place the shape has not, a point or label far off, an unknown kind', () => {
    for (const mark of [
      { at: 360, id: 'a', shape: 'ellipse', type: 'point' },
      { at: 'centre', id: 'a', shape: 'rect', type: 'point' },
      { at: 4, id: 'a', shape: 'rect', type: 'point' },
      { at: [17, 0], id: 'a', shape: 'rect', type: 'point' },
      { coords: [17, 0], id: 't', shape: 'rect', text: 'far', type: 'text' },
      { coords: [[0, 0]], id: 'l', shape: 'rect', type: 'polyline' },
      { at: 1, id: 'p', shape: 'star', type: 'point' },
    ])
      expect(isShapeMark(mark)).toBe(false);
  });
});

it('keeps moved labels within the drawn extent at unequal scales', () => {
  expect(
    marksBox(
      [
        {
          coords: [-1, 0],
          id: 'A',
          labelOffset: [-40, 12],
          name: 'A',
          type: 'point',
        },
        { coords: [1, 0], id: 'B', type: 'point' },
        {
          id: 's',
          labelOffset: [60, -20],
          measure: true,
          points: ['A', 'B'],
          type: 'segment',
        },
      ],
      [20, 4]
    )
  ).toEqual([-3, -3, 3, 5]);
});
