/** Scale the printed mark independently of its arms and text size. */
export const ANGLE_SCALES = [0.5, 1, 1.5, 2, 3];

export type AngleStyle = {
  arcScale?: number;
  labelDistance?: number;
};
