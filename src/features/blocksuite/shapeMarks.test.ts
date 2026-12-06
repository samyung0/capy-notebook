import { describe, expect, it } from 'vitest';
import type { GraphElement } from '@/features/graph/model';
import {
  isShapeMark,
  markOfGraph,
  marksToGraph,
  nearestPlace,
  outlineOf,
  placeAt,
  readyPlaces,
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
    expect(readyPlaces('triangle').map(({ id }) => id)).toEqual([
      'triangle-0',
      'triangle-1',
      'triangle-2',
    ]);
    expect(readyPlaces('ellipse')).toEqual([{ at: 'centre', id: 'ellipse-o' }]);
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
  it('puts a point round a circle by its angle, and back', () => {
    expect(placeAt(circle, 90)).toEqual([0, 50]);
    expect(placeAt(circle, 'centre')).toEqual([0, 0]);
    expect(nearestPlace(circle, [-30, -30])).toBe(225);
    expect(nearestPlace(circle, [10, 0])).toBe(0);
  });

  it("puts a point on a polygon's side by its share, a whole number a corner", () => {
    expect(placeAt(triangle, 0.5)).toEqual([0, -50]);
    expect(placeAt(triangle, 2)).toEqual([0, 50]);
    expect(placeAt(triangle, 'centre')).toBeNull();
    expect(placeAt(triangle, 3)).toBeNull();
    // Below the base: its nearest point; past the last corner, the first.
    expect(nearestPlace(triangle, [50, -80])).toBe(0.75);
    expect(nearestPlace(triangle, [-120, -60])).toBe(0);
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

  it("puts points on the outline and labels on the box's shares", () => {
    expect(marksToGraph(marks, 'ellipse', circle)).toEqual([
      { coords: [0, 0], id: 'ellipse-o', name: 'O', type: 'point' },
      { coords: [-50, 0], id: 'a', name: 'A', type: 'point' },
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
      { coords: [0, -50], id: 'd', type: 'point' },
      { id: 's', points: ['triangle-0', 'd'], type: 'segment' },
    ]);
  });

  it('stores a dragged point at its place on the outline, a centre at its own', () => {
    const moved: GraphElement = {
      coords: [0, 70],
      id: 'a',
      name: 'A',
      type: 'point',
    };
    expect(markOfGraph(moved, 'ellipse', circle)).toEqual({
      at: 90,
      id: 'a',
      name: 'A',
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

  it('refuses a place the shape has not, an arc off a circle, an unknown kind', () => {
    for (const mark of [
      { at: 360, id: 'a', shape: 'ellipse', type: 'point' },
      { at: 'centre', id: 'a', shape: 'rect', type: 'point' },
      { at: 4, id: 'a', shape: 'rect', type: 'point' },
      {
        center: 'rect-0',
        id: 'arc',
        points: ['rect-1', 'rect-2'],
        shape: 'rect',
        type: 'arc',
      },
      { coords: [3, 0], id: 't', shape: 'rect', text: 'far', type: 'text' },
      { coords: [[0, 0]], id: 'l', shape: 'rect', type: 'polyline' },
      { at: 1, id: 'p', shape: 'star', type: 'point' },
    ])
      expect(isShapeMark(mark)).toBe(false);
  });
});
