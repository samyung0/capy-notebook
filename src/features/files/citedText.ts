import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { TextItem, TextStyle } from 'pdfjs-dist/types/src/display/api';
import type { NormalizedCitationRegion } from './citationRegions';

/** A cited passage's first 400 characters and, when that cut it, its last 80
 * (`snippet` and `snippetEnd` of a chat citation). */
export interface CitedText {
  end?: string;
  start: string;
}

type Box = Pick<NormalizedCitationRegion, 'bottom' | 'left' | 'right' | 'top'>;
type Place = { box: Box; page: number };

/** Text as matching compares it: glyph forms made plain, no whitespace. */
const plain = (text: string) => text.normalize('NFKC').replace(/\s/g, '');

/** Where `part` is in `text` when it is there once from `from` on, else -1. */
function onlyIndex(text: string, part: string, from = 0) {
  const at = part ? text.indexOf(part, from) : -1;
  return at >= 0 && text.indexOf(part, at + 1) < 0 ? at : -1;
}

/** The box, in PDF units, of the share of a text run from `from` to `to`
 * (0 to 1), as its two opposite corners. */
function runCorners(
  { height, transform, width }: TextItem,
  { ascent, descent, vertical }: TextStyle,
  from: number,
  to: number
) {
  const [a, b, c, d, x, y] = transform as number[];
  // Unit vectors along the run and up from its baseline.
  const along = Math.hypot(a!, b!) || 1;
  const up = Math.hypot(c!, d!) || 1;
  const at = (run: number, rise: number) => [
    x! + (a! / along) * run + (c! / up) * rise,
    y! + (b! / along) * run + (d! / up) * rise,
  ];
  // A vertical run goes down the page from its first character.
  if (vertical)
    return [at(-width / 2, -height * from), at(width / 2, -height * to)];
  return [
    at(width * from, height * (descent || -0.2)),
    at(width * to, height * (ascent || 0.8)),
  ];
}

/** The parser's boxes narrowed to the cited text, a box a page: chunks can
 * share one parser block, whose box holds them all. The text is looked for
 * inside `boxes` alone; when it isn't there exactly once, they stay as they
 * are. */
export async function citedBoxes(
  pdf: PDFDocumentProxy,
  boxes: readonly NormalizedCitationRegion[],
  cited: CitedText
): Promise<readonly NormalizedCitationRegion[]> {
  // Each box's characters: the boxes are in reading order, a page's text runs
  // are not always.
  const inBox: { letters: string; place: Place }[][] = boxes.map(() => []);
  const numbers = [...new Set(boxes.map(({ page }) => page))].sort(
    (a, b) => a - b
  );
  for (const number of numbers) {
    if (number > pdf.numPages) return boxes;
    const page = await pdf.getPage(number);
    const viewport = page.getViewport({ scale: 1 });
    const { items, styles } = await page.getTextContent();
    for (const item of items) {
      if (!('str' in item) || !item.str) continue;
      const characters = [...item.str];
      characters.forEach((character, i) => {
        const letters = plain(character);
        if (!letters) return;
        const [p, q] = runCorners(
          item,
          styles[item.fontName]!,
          i / characters.length,
          (i + 1) / characters.length
        ).map(([x, y]) => viewport.convertToViewportPoint(x!, y!));
        const box = {
          bottom: (Math.max(p![1]!, q![1]!) / viewport.height) * 1000,
          left: (Math.min(p![0]!, q![0]!) / viewport.width) * 1000,
          right: (Math.max(p![0]!, q![0]!) / viewport.width) * 1000,
          top: (Math.min(p![1]!, q![1]!) / viewport.height) * 1000,
        };
        const x = (box.left + box.right) / 2;
        const y = (box.top + box.bottom) / 2;
        const at = boxes.findIndex(
          ({ bottom, left, page: on, right, top }) =>
            on === number && left <= x && x <= right && top <= y && y <= bottom
        );
        inBox[at]?.push({ letters, place: { box, page: number } });
      });
    }
  }
  const characters = inBox.flat();
  const text = characters.map(({ letters }) => letters).join('');
  // A place for every UTF-16 unit of `text`.
  const places = characters.flatMap(({ letters, place }) =>
    Array.from({ length: letters.length }, () => place)
  );
  const start = plain(cited.start);
  const from = onlyIndex(text, start);
  if (from < 0) return boxes;
  let to = from + start.length;
  if (cited.end) {
    const end = plain(cited.end);
    const at = onlyIndex(text, end, from);
    if (at < 0) return boxes;
    to = at + end.length;
  }
  const found = new Map<number, Box>();
  for (const { box, page } of places.slice(from, to)) {
    const held = found.get(page) ?? box;
    found.set(page, {
      bottom: Math.min(1000, Math.max(held.bottom, box.bottom)),
      left: Math.max(0, Math.min(held.left, box.left)),
      right: Math.min(1000, Math.max(held.right, box.right)),
      top: Math.max(0, Math.min(held.top, box.top)),
    });
  }
  return [...found].map(([page, box], sourceIndex) => ({
    ...box,
    page,
    sourceIndex,
  }));
}
