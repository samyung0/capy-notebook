import { BOARD_CATALOG } from '@/api/board.generated';

/** Scale the printed mark independently of its arms and text size. */
export const ANGLE_SCALES: readonly number[] = BOARD_CATALOG.angleScales;

export type AngleStyle = {
  arcScale?: number;
  labelDistance?: number;
};
