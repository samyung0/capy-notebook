import type { PDFPageProxy } from 'pdfjs-dist';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { expect, it } from 'vitest';
import { pdfPageLayer } from './pdfPageLayer';

const LINE = 'A printed line of a question, long enough to count';

/** Text shown on the page, or in a hidden layer (render mode 3). */
const text = (words: string, mode = 0) =>
  `BT /F 12 Tf ${mode} Tr 50 700 Td (${words}) Tj ET\n`;
/** A one-pixel image stretched over `width` by `height` points. */
const image = (width: number, height: number) =>
  `q ${width} 0 0 ${height} 0 0 cm BI /W 1 /H 1 /CS /G /BPC 8 ID x EI Q\n`;

async function layerOf(draw: string) {
  const pdf = await getDocument({
    data: new TextEncoder().encode(`%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Count 1 /Kids [4 0 R] >> endobj
3 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
4 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800]
/Resources << /Font << /F 3 0 R >> >> /Contents 5 0 R >> endobj
5 0 obj << /Length ${draw.length} >> stream
${draw}
endstream endobj
trailer << /Root 1 0 R >>`),
    verbosity: 0,
  }).promise;
  try {
    return await pdfPageLayer(
      (await pdf.getPage(1)) as unknown as PDFPageProxy
    );
  } finally {
    await pdf.destroy();
  }
}

it.each([
  ['printed text', text(LINE), 'born_digital'],
  ['printed text and a figure', text(LINE) + image(200, 100), 'born_digital'],
  ['a scan', image(600, 800), 'scan'],
  ['a scan over its hidden text', text(LINE, 3) + image(600, 800), 'scan'],
  ['a scan over text drawn under it', text(LINE) + image(600, 800), 'scan'],
  ['nothing', '', 'blank'],
  ['a few words', text('BLANK PAGE'), 'blank'],
  // The server calls it a scan when the parser read text on it.
  ['hidden text alone', text(LINE, 3), 'blank'],
])('says what a page of %s is', async (_, draw, layer) => {
  expect(await layerOf(draw)).toBe(layer);
});
