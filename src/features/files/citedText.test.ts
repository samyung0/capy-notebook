import type { PDFDocumentProxy } from 'pdfjs-dist';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { expect, it } from 'vitest';
import type { NormalizedCitationRegion } from './citationRegions';
import { citedBoxes } from './citedText';

/** A PDF of 400 by 600 pt pages, each its own drawing commands. */
function open(...pages: { draw: string; rotate?: number }[]) {
  const text = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + 2 * i} 0 R`).join(' ')}] >> endobj
3 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
${pages
  .map(
    ({ draw, rotate = 0 }, i) => `${4 + 2 * i} 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Rotate ${rotate}
/Resources << /Font << /F 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >> endobj
${5 + 2 * i} 0 obj << /Length ${draw.length} >> stream
${draw}
endstream endobj`
  )
  .join('\n')}
trailer << /Root 1 0 R >>`;
  return getDocument({ data: new TextEncoder().encode(text), verbosity: 0 })
    .promise as Promise<unknown> as Promise<PDFDocumentProxy>;
}
/** A line of 12 pt text, its baseline `y` points down the page. */
const line = (y: number, words: string, x = 40) =>
  `BT /F 12 Tf ${x} ${600 - y} Td (${words}) Tj ET\n`;
const box = (
  top: number,
  bottom: number,
  { page = 1, sourceIndex = 0 } = {}
): NormalizedCitationRegion => ({
  bottom,
  left: 0,
  page,
  right: 1000,
  sourceIndex,
  top,
});

it('narrows a box chunks share to the cited text, once in it', async () => {
  const pdf = await open({
    draw:
      line(80, 'First passage') +
      line(95, 'wraps here.') +
      line(150, 'Second passage.') +
      line(200, 'Repeated') +
      line(250, 'Repeated'),
  });
  const shared = [box(0, 1000)];
  const [first] = await citedBoxes(pdf, shared, {
    start: 'First passage wraps here.',
  });
  expect(first!.left).toBeCloseTo(100, 0);
  expect(first!.top).toBeGreaterThan(110);
  expect(first!.bottom).toBeLessThan(170);
  // Twice in the box, or not in it: the parser's box stays.
  expect(await citedBoxes(pdf, shared, { start: 'Repeated' })).toBe(shared);
  const above = [box(0, 200)];
  expect(await citedBoxes(pdf, above, { start: 'Second passage.' })).toBe(
    above
  );
});

it('finds a cut passage by its two ends, over boxes in reading order', async () => {
  const pdf = await open(
    // Drawn out of order: the page's last lines first.
    { draw: line(500, 'and goes on') + line(100, 'It starts') },
    { draw: line(100, 'until it ends.') + line(300, 'Another.') }
  );
  const boxes = [
    box(100, 300),
    box(700, 900, { sourceIndex: 1 }),
    box(0, 1000, { page: 2, sourceIndex: 2 }),
  ];
  const found = await citedBoxes(pdf, boxes, {
    end: 'it ends.',
    start: 'It starts and',
  });
  expect(found.map(({ page }) => page)).toEqual([1, 2]);
  expect(found[0]!.top).toBeLessThan(170);
  expect(found[0]!.bottom).toBeGreaterThan(830);
  expect(found[1]!.bottom).toBeLessThan(200);
});

it('places text on a turned page as it is shown', async () => {
  const pdf = await open({ draw: line(80, 'Turned.'), rotate: 90 });
  const [found] = await citedBoxes(pdf, [box(0, 1000)], { start: 'Turned.' });
  expect(found!.left).toBeGreaterThan(800);
  expect(found!.top).toBeCloseTo(100, 0);
});
