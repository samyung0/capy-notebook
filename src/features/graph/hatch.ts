import type { DrawContext } from './draw';
import type { Frame, HatchStyle } from './model';

/** Clip one batch of hatch lines to the actual contours, even on SVG export.
 * Save and restore paint only. The current path needs rebuilding for a border. */
export function hatchRegion(
  ctx: DrawContext,
  frame: Frame,
  style?: HatchStyle
) {
  const { x, y, w, h } = frame;
  ctx.save();
  ctx.clip();
  ctx.globalAlpha = style?.darkHatch ? 1 : 0.65;
  ctx.setLineDash([]);
  ctx.lineWidth = style?.thickHatch ? 2 : 1;
  ctx.beginPath();
  const span = w + h;
  const step = Math.max(style?.denseHatch ? 6 : 10, span / 1024);
  for (let i = 0; i <= 1024 && i * step <= span; i++) {
    const start = x + i * step;
    ctx.moveTo(start, y);
    ctx.lineTo(start - h, y + h);
  }
  ctx.stroke();
  ctx.restore();
}
