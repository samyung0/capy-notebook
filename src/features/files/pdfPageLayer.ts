import type { PDFPageProxy } from 'pdfjs-dist';
import { AnnotationMode, OPS, Util } from 'pdfjs-dist/legacy/build/pdf.mjs';

/** What a PDF page is. Born digital: it shows at least 40 characters and no
 * image covers nine tenths of it. Blank: fewer, and no image. A scan is the
 * rest, one with a hidden text layer too. */
export type PdfPageLayer = 'blank' | 'born_digital' | 'scan';

const VISIBLE_CHARS = 40;
const IMAGE_COVERS_PAGE = 0.9;
/** A page holding more text than this is no page of a paper: its picture goes. */
const PAGE_CHARS_MOST = 100_000;

/** Text render modes that show nothing: invisible, and clipping alone. */
const UNSEEN_MODES = [3, 7];

const IMAGES = new Set<number>([
  OPS.paintImageXObject,
  OPS.paintInlineImageXObject,
  OPS.paintImageMaskXObject,
  OPS.paintSolidColorImageMask,
]);
/** Several small images PDF.js draws at once. */
const IMAGE_GROUPS = new Set<number>([
  OPS.paintInlineImageXObjectGroup,
  OPS.paintImageMaskXObjectGroup,
  OPS.paintImageXObjectRepeat,
  OPS.paintImageMaskXObjectRepeat,
]);

/** Reads it from the page's drawing commands, its annotations left out. */
export async function pdfPageLayer(page: PDFPageProxy): Promise<PdfPageLayer> {
  const { argsArray, fnArray } = await page.getOperatorList({
    annotationMode: AnnotationMode.DISABLE,
  });
  const [left, bottom, right, top] = page.view as [
    number,
    number,
    number,
    number,
  ];
  let state = { alpha: 1, matrix: [1, 0, 0, 1, 0, 0], mode: 0 };
  const saved: (typeof state)[] = [];
  let characters = 0;
  let visible = 0;
  let images = false;
  let covered = 0;
  fnArray.forEach((fn, i) => {
    const args = argsArray[i];
    switch (fn) {
      case OPS.save:
      case OPS.beginGroup:
        saved.push({ ...state });
        return;
      case OPS.restore:
      case OPS.endGroup:
      case OPS.paintFormXObjectEnd:
        state = saved.pop() ?? state;
        return;
      case OPS.paintFormXObjectBegin:
        saved.push({ ...state });
        if (args[0]) state.matrix = Util.transform(state.matrix, args[0]);
        return;
      case OPS.transform:
        state.matrix = Util.transform(state.matrix, args);
        return;
      case OPS.setTextRenderingMode:
        state.mode = args[0];
        return;
      case OPS.setGState:
        for (const [key, value] of args[0])
          if (key === 'ca') state.alpha = value;
        return;
      case OPS.showText: {
        // Numbers among the glyphs are spacing.
        const shown = args[0].filter(
          (glyph: unknown) => glyph && typeof glyph === 'object'
        ).length;
        characters += shown;
        if (state.alpha !== 0 && !UNSEEN_MODES.includes(state.mode))
          visible += shown;
        return;
      }
    }
    if (IMAGE_GROUPS.has(fn)) images = true;
    if (!IMAGES.has(fn)) return;
    images = true;
    // An image fills the unit square.
    const [x0, y0, x1, y1] = Util.getAxialAlignedBoundingBox(
      [0, 0, 1, 1],
      state.matrix
    ) as [number, number, number, number];
    const width = Math.min(x1, right) - Math.max(x0, left);
    const height = Math.min(y1, top) - Math.max(y0, bottom);
    if (width > 0 && height > 0)
      covered = Math.max(
        covered,
        (width * height) / ((right - left) * (top - bottom))
      );
  });
  if (characters > PAGE_CHARS_MOST) return 'scan';
  if (visible >= VISIBLE_CHARS)
    return covered < IMAGE_COVERS_PAGE ? 'born_digital' : 'scan';
  return images ? 'scan' : 'blank';
}
