import { degreesAt, facesBend, lineOnFace } from './figure';
import type { FaceRef, PlacedMark, PointRef } from './form';
import {
  dot,
  EPS,
  flatOf,
  mul,
  placeOn,
  planeOf,
  pointOf,
  type Solid,
  sub,
} from './mesh';

export type PlaneSource =
  | { type: 'foot'; at: PointRef }
  | { type: 'lineFace'; line: [PointRef, PointRef] }
  | { type: 'faceAngle'; face: FaceRef };

/** The preview and the saved mark resolve from the same model coordinates.
 * A foot belongs to its finite face, even when its plane extends farther. */
export function planeMark(
  solid: Solid,
  source: PlaneSource,
  face: FaceRef,
  id: string
): { mark: PlacedMark; value: number } | null {
  const flat = flatOf(solid, face);
  if (!flat) return null;
  switch (source.type) {
    case 'foot': {
      const p = pointOf(solid, source.at);
      if (!p) return null;
      const { normal, point } = planeOf(solid, flat);
      const off = dot(sub(p, point), normal);
      if (Math.abs(off) < EPS) return null;
      const at = placeOn(solid, flat, sub(p, mul(normal, off)));
      if (!at) return null;
      return {
        mark: { from: source.at, id, to: { ...face, ...at }, type: 'segment' },
        value: Math.abs(off),
      };
    }
    case 'lineFace': {
      const [a, b] = source.line.map((ref) => pointOf(solid, ref));
      const drop = a && b && lineOnFace(solid, [a, b], flat);
      if (!drop) return null;
      return {
        mark: { face, id, line: source.line, text: 'θ', type: 'lineFace' },
        value: degreesAt(drop.near, drop.far, drop.foot),
      };
    }
    case 'faceAngle': {
      const first = flatOf(solid, source.face);
      const bend = first && facesBend(solid, first, flat);
      if (!bend) return null;
      return {
        mark: { faces: [source.face, face], id, text: 'θ', type: 'faceAngle' },
        value: degreesAt(bend.middle, ...bend.arms),
      };
    }
  }
}
