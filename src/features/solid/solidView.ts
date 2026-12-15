import { type Box, type Turn, unturned } from './figure';
import {
  cross,
  dot,
  EPS,
  length3,
  mul,
  sub,
  unit,
  type Vec,
  type Vec3,
} from './mesh';
import { axes } from './moveSurface';
import type { Surface } from './surface';

export const centre = ({ x, y, w, h }: Box): Vec => [x + w / 2, y + h / 2];
/** Keep the point under a moving pinch centre (or the mouse) stationary in
 * model space. The fit and the card's own rectangle never change. */
export class SolidView {
  scale = 1;
  offset: Vec = [0, 0];
  reset() {
    this.scale = 1;
    this.offset = [0, 0];
  }
  change(room: Box, factor: number, from = centre(room), to = from) {
    const scale = Math.min(8, Math.max(0.25, this.scale * factor));
    const ratio = scale / this.scale;
    const [x, y] = centre(room);
    const shift = (i: number, c: number, limit: number) =>
      Math.min(
        limit,
        Math.max(-limit, to[i] - c + (this.offset[i] + c - from[i]) * ratio)
      );
    const reach = (Math.max(0, Math.min(room.w, room.h)) * scale) / 2;
    this.offset = [
      shift(0, x, Math.max(0, room.w / 2 - 32) + reach),
      shift(1, y, Math.max(0, room.h / 2 - 32) + reach),
    ];
    this.scale = scale;
  }
  frame(room: Box, pad: number) {
    const [x, y] = centre(room);
    const w = Math.max(1, room.w - 2 * pad) * this.scale;
    const h = Math.max(1, room.h - 2 * pad) * this.scale;
    return {
      h,
      w,
      x: x + this.offset[0] - w / 2,
      y: y + this.offset[1] - h / 2,
    };
  }
}

export type SheetPlane = {
  turn: Turn;
  origin: Vec3;
  basis: Vec3[];
  names: string[];
};
/** Axis-aligned sheets keep their two world coordinates. For a slanted
 * section use distances along its own plane, measured from vertex A. */
export function sheetPlane(s: Surface): SheetPlane | null {
  const [a, b, c] = s.faces[0].map((i) => s.vertices[i]);
  let n = unit(cross(sub(b, a), sub(c, a)));
  if (s.vertices.some((v) => Math.abs(dot(n, sub(v, a))) > EPS)) return null;
  const aligned = axes.findIndex((axis) => length3(cross(n, axis)) < EPS);
  if (aligned >= 0) {
    const origin = mul(axes[aligned], a[aligned]);
    const ids = [
      [2, 1],
      [0, 2],
      [0, 1],
    ][aligned];
    return {
      basis: ids.map((i) => axes[i]),
      names: ids.map((i) => 'XYZ'[i]),
      origin,
      turn: [
        { pitch: 0, yaw: 90 },
        { pitch: 90, yaw: 0 },
        { pitch: 0, yaw: 0 },
      ][aligned],
    };
  }
  if (n[2] < 0) n = mul(n, -1);
  const turn = {
    pitch: (Math.asin(Math.min(1, Math.max(-1, n[1]))) * 180) / Math.PI,
    yaw: (Math.atan2(-n[0], n[2]) * 180) / Math.PI,
  };
  return {
    basis: [unturned(axes[0], turn), unturned(axes[1], turn)],
    names: ['U', 'V'],
    origin: a,
    turn,
  };
}
export const sheetValues = (plane: SheetPlane, v: Vec3) =>
  plane.basis.map((axis) => dot(sub(v, plane.origin), axis));
