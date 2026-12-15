import type { SectionAt, SectionMeasure } from './form';
import {
  cross,
  dot,
  EPS,
  length3,
  mean,
  mul,
  type Solid,
  sub,
  unit,
  type Vec3,
} from './mesh';
import { sectionProfile } from './roundSection';
import { planarConvex } from './surface';

export type Reading = {
  centre: Vec3;
  normal: Vec3;
  value: number;
  line?: [Vec3, Vec3];
};
type Readings = Partial<Record<SectionMeasure, Reading>>;

function distance(centre: Vec3, normal: Vec3, signed: number): Reading {
  return {
    centre,
    line: [sub(centre, mul(normal, signed)), centre],
    normal,
    value: Math.abs(signed),
  };
}

export function polygonMeasures(points: Vec3[], base?: Vec3[]): Readings {
  if (points.length < 3 || !planarConvex(points)) return {};
  const centre = mean(points);
  const [a, b, c] = points;
  const normal = unit(cross(sub(b, a), sub(c, a)));
  let area = 0;
  for (let i = 2; i < points.length; i++) {
    area += length3(cross(sub(points[i - 1], a), sub(points[i], a))) / 2;
  }
  const readings: Readings = { area: { centre, normal, value: area } };
  if (base && base.length >= 3) {
    const height = dot(sub(centre, base[0]), normal);
    if (
      Math.abs(height) > EPS &&
      base.every((p) => Math.abs(dot(sub(p, base[0]), normal)) <= EPS)
    )
      readings.distance = distance(centre, normal, height);
  }
  return readings;
}

// Integrate the actual width of the section, independent of the drawn rim.
// q = mid ± half*cos(theta) smooths the square roots at the ends. Split the
// interval near the tips for cuts that just graze a cap. Each subinterval
// uses eight Gauss-Legendre nodes, mirrored for the other half of the cut.
const samples = (() => {
  const nodes: [number, number][] = [];
  let from = 0;
  for (const to of [Math.PI / 32, Math.PI / 8, Math.PI / 2]) {
    const m = (from + to) / 2;
    const h = (to - from) / 2;
    for (const [x, w] of [
      [0.183_434_642_495_649_8, 0.362_683_783_378_362],
      [0.525_532_409_916_329, 0.313_706_645_877_887_3],
      [0.796_666_477_413_626_7, 0.222_381_034_453_374_5],
      [0.960_289_856_497_536_3, 0.101_228_536_290_376_3],
    ]) {
      for (const angle of [m - h * x, m + h * x])
        nodes.push([Math.cos(angle), h * w * Math.sin(angle)]);
    }
    from = to;
  }
  return nodes;
})();

export function roundMeasures(solid: Solid, at: SectionAt): Readings {
  const profile = sectionProfile(solid, at);
  if (!profile) return {};
  const { low, high, s, c, u, v, d, width, circular } = profile;
  const mid = (low + high) / 2;
  const half = (high - low) / 2;
  const x = s * d + c * mid;
  const centre: Vec3 = [x * u, c * d - s * mid, x * v];
  const normal: Vec3 = [s * u, c, s * v];
  const readings: Readings = {
    distance: distance(centre, normal, profile.distance),
  };
  if (circular) {
    readings.radius = { centre, normal, value: half };
    readings.diameter = { centre, normal, value: 2 * half };
    readings.area = { centre, normal, value: Math.PI * half * half };
    const { side, kind } = solid.parts[at.part];
    if (side && (kind === 'cone' || kind === 'frustum')) {
      const { r0, y0 } = side;
      readings.slant = {
        centre,
        line: [
          [r0, y0, 0],
          [half, d, 0],
        ],
        normal,
        value: Math.hypot(r0 - half, d - y0),
      };
    }
  } else {
    let area = 0;
    for (const [offset, weight] of samples) {
      const delta = half * offset;
      area += (high - low) * weight * (width(mid - delta) + width(mid + delta));
    }
    readings.area = { centre, normal, value: area };
  }
  return readings;
}
