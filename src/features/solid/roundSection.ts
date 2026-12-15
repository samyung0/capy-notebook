import type { SectionAt } from './form';
import type { Solid, Vec3 } from './mesh';

const radians = Math.PI / 180;

// A bearing of zero tilts the plane normal from +Y towards +X.
// Work in a vertical plane through the axis. The second horizontal
// coordinate is recovered from the circle at the current height.
export function sectionRange(solid: Solid, part: number, tilt: number) {
  const shape = solid.parts[part];
  if (!shape) return null;
  const { side, ball, dome } = shape;
  const s = Math.sin(tilt * radians),
    c = Math.cos(tilt * radians);
  if (side) {
    const { y0, y1, r0, r1 } = side;
    const lo = Math.min(c * y0 - s * r0, c * y1 - s * r1);
    const hi = Math.max(c * y0 + s * r0, c * y1 + s * r1);
    return { lo, span: hi - lo };
  }
  const round = ball ?? dome;
  if (!round) return null;
  const centre = solid.vertices[round.centre][1];
  const below = dome ? s * round.r : round.r;
  return { lo: c * centre - below, span: below + round.r };
}

// A section is symmetric about the local q axis. Its profile gives the
// exact half width before the renderer samples points along the rim.
export function sectionProfile(solid: Solid, at: SectionAt) {
  const { part, bearing, tilt, t } = at;
  const range = sectionRange(solid, part, tilt);
  if (!range || !(t > 0 && t < 1)) return null;
  const { side, ball, dome } = solid.parts[part];
  const s = Math.sin(tilt * radians),
    c = Math.cos(tilt * radians);
  const u = Math.cos(bearing * radians),
    v = Math.sin(bearing * radians);
  const d = range.lo + t * range.span;
  // The plane in local radial coordinates is x=s*d+c*q, y=c*d-s*q.
  // Intersect it with the two caps and the two sloping sides. For a
  // sphere, its true circular section gives the interval directly.
  let low = Number.NEGATIVE_INFINITY,
    high = Number.POSITIVE_INFINITY;
  const clip = (constant: number, slope: number) => {
    // constant + slope*q >= 0
    if (slope > 0) low = Math.max(low, -constant / slope);
    else if (slope < 0) high = Math.min(high, -constant / slope);
    else if (constant < 0) high = Number.NEGATIVE_INFINITY;
  };
  let circular = tilt === 0;
  let widthSquared: (q: number) => number;
  if (side) {
    const { y0, y1, r0, r1 } = side;
    const slope = (r1 - r0) / (y1 - y0);
    const radius = r0 + slope * (c * d - y0);
    clip(c * d - y0, -s);
    clip(y1 - c * d, s);
    clip(radius - s * d, -s * slope - c);
    clip(radius + s * d, -s * slope + c);
    widthSquared = (q) => (radius - s * slope * q) ** 2 - (s * d + c * q) ** 2;
  } else {
    const round = ball ?? dome;
    if (!round) return null;
    const y = solid.vertices[round.centre][1];
    const mid = -s * y;
    const squared = round.r ** 2 - (d - c * y) ** 2;
    if (squared <= 0) return null;
    const radius = Math.sqrt(squared);
    low = mid - radius;
    high = mid + radius;
    if (dome) clip(c * d - y, -s);
    circular = mid + radius - high <= 1e-9;
    widthSquared = (q) => squared - (q - mid) ** 2;
  }
  if (!(low < high && Number.isFinite(high - low))) return null;
  return {
    c,
    circular,
    d,
    distance: t * range.span,
    high,
    low,
    s,
    u,
    v,
    width: (q: number) => Math.sqrt(Math.max(0, widthSquared(q))),
  };
}

export function roundSection(solid: Solid, at: SectionAt): Vec3[] {
  const profile = sectionProfile(solid, at);
  if (!profile) return [];
  const { low, high, s, c, u, v, d, width } = profile;
  // Cosine spacing resolves the ends of ellipses. If a cap clips the
  // curve, joining the two mirrored branches draws its straight chord.
  const front: Vec3[] = [],
    back: Vec3[] = [];
  const steps = 64;
  for (let i = 0; i <= steps; i++) {
    const q = low + ((high - low) * (1 - Math.cos((Math.PI * i) / steps))) / 2;
    const x = s * d + c * q,
      y = c * d - s * q;
    const z = width(q);
    front.push([x * u - z * v, y, x * v + z * u]);
    if (z > 1e-6) back.push([x * u + z * v, y, x * v - z * u]);
  }
  return front.concat(back.reverse());
}
