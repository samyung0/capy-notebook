import type { PptxFontFace } from '@betteroffice/pptx/viewer';
import { unzipSync } from 'fflate';
import { officeMark } from '@/lib/officeMarks';
import caladeaBoldUrl from '../../vendor/betteroffice/packages/fonts/assets/Caladea-Bold.ttf?url';
import caladeaBoldItalicUrl from '../../vendor/betteroffice/packages/fonts/assets/Caladea-BoldItalic.ttf?url';
import caladeaItalicUrl from '../../vendor/betteroffice/packages/fonts/assets/Caladea-Italic.ttf?url';
import caladeaRegularUrl from '../../vendor/betteroffice/packages/fonts/assets/Caladea-Regular.ttf?url';
import boldUrl from '../../vendor/betteroffice/packages/fonts/assets/LiberationSans-Bold.ttf?url';
import boldItalicUrl from '../../vendor/betteroffice/packages/fonts/assets/LiberationSans-BoldItalic.ttf?url';
import italicUrl from '../../vendor/betteroffice/packages/fonts/assets/LiberationSans-Italic.ttf?url';
import regularUrl from '../../vendor/betteroffice/packages/fonts/assets/LiberationSans-Regular.ttf?url';
import latinBoldUrl from './fonts/CapySansLatin-Bold.ttf?url';
import latinBoldItalicUrl from './fonts/CapySansLatin-BoldItalic.ttf?url';
import latinItalicUrl from './fonts/CapySansLatin-Italic.ttf?url';
import latinRegularUrl from './fonts/CapySansLatin-Regular.ttf?url';
import latinExtras from './fonts/latinExtras.json';

export interface PptxFaceSource {
  bold: boolean;
  family: 'Arial' | 'Cambria';
  italic: boolean;
  url: string;
}

/**
 * Metric-compatible faces under the names decks ask for: Liberation Sans as
 * Arial, and Caladea as Cambria for the chat decks' editorial titles. The
 * engine falls back to the first face registered, Arial regular, for every
 * family it lacks. `latin` is the Arial face cut to Latin, Greek and common
 * symbols (about half the bytes; scripts/office-fonts/subset_pptx_faces.py),
 * which a viewer loads unless the deck's text needs the full face.
 */
const FACES: readonly (PptxFaceSource & { latin?: string })[] = [
  {
    bold: false,
    family: 'Arial',
    italic: false,
    latin: latinRegularUrl,
    url: regularUrl,
  },
  {
    bold: true,
    family: 'Arial',
    italic: false,
    latin: latinBoldUrl,
    url: boldUrl,
  },
  {
    bold: false,
    family: 'Arial',
    italic: true,
    latin: latinItalicUrl,
    url: italicUrl,
  },
  {
    bold: true,
    family: 'Arial',
    italic: true,
    latin: latinBoldItalicUrl,
    url: boldItalicUrl,
  },
  { bold: false, family: 'Cambria', italic: false, url: caladeaRegularUrl },
  { bold: true, family: 'Cambria', italic: false, url: caladeaBoldUrl },
  { bold: false, family: 'Cambria', italic: true, url: caladeaItalicUrl },
  { bold: true, family: 'Cambria', italic: true, url: caladeaBoldItalicUrl },
];
const loads = new Map<string, Promise<PptxFontFace>>();

/** One face, fetched and registered as a FontFace once per frame. */
export function loadPptxFace(source: PptxFaceSource): Promise<PptxFontFace> {
  let load = loads.get(source.url);
  if (!load) {
    load = loadFace(source);
    loads.set(source.url, load);
    const started = load;
    started.catch(() => {
      if (loads.get(source.url) === started) loads.delete(source.url);
    });
  }
  return load;
}

/** Every face, in full: an editor can be asked for any style, any
 * character or Cambria. */
export function loadPptxFonts(): Promise<PptxFontFace[]> {
  return Promise.all(FACES.map(loadPptxFace));
}

// The deck's attributes as pptx-parse reads them (`parse_bool`).
const ITALIC = /\si="(?:1|true|on)"/;
const CAMBRIA = /typeface="\s*cambria\s*"/i;
// Text nodes and bullet characters: the rest of a part's attributes name
// fonts and styles, and a theme names fonts for every script.
const TEXT = /<a:buChar char="([^"]*)"|>([^<]+)</g;
const ENTITY = /&#(x[0-9a-f]+|\d+);/gi;
const NOT_ASCII = /[\u0080-\uffff]|&#/;

/** Whether `codepoint` is one the full Arial faces have and the Latin ones
 * lack: `latinExtras` holds those as sorted `[first, last]` ranges. */
function onlyInFullFace(codepoint: number) {
  let low = 0;
  let high = latinExtras.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [first, last] = latinExtras[middle];
    if (codepoint < first) high = middle - 1;
    else if (codepoint > last) low = middle + 1;
    else return true;
  }
  return false;
}

/** Whether some text in `part` needs the full Arial faces (Cyrillic,
 * Hebrew, IPA, polytonic Greek and the like). */
function needsFullFace(part: string) {
  if (!NOT_ASCII.test(part)) return false;
  for (const [, bullet, node] of part.matchAll(TEXT)) {
    const text = (bullet ?? node).replace(ENTITY, (_, code: string) => {
      const codepoint =
        code[0] === 'x' || code[0] === 'X'
          ? Number.parseInt(code.slice(1), 16)
          : Number(code);
      return codepoint <= 0x10_ff_ff ? String.fromCodePoint(codepoint) : '';
    });
    for (const char of text)
      if (onlyInFullFace(char.codePointAt(0) ?? 0)) return true;
  }
  return false;
}

/**
 * The faces a viewer of this deck can need, from its XML parts (slides,
 * layouts, masters, theme, charts, diagrams): Arial regular and bold always
 * (every family without a face falls back to Arial, and tables and chart
 * titles are bold without saying so), italics only when some part sets
 * italic, and Cambria only when some part names it. Arial is its Latin cut
 * unless some text needs the full face.
 */
export function pptxDeckFaces(parts: readonly string[]): PptxFaceSource[] {
  const italic = parts.some((part) => ITALIC.test(part));
  const cambria = parts.some((part) => CAMBRIA.test(part));
  const full = parts.some(needsFullFace);
  return FACES.filter(
    (source) =>
      (source.family === 'Arial' || cambria) && (italic || !source.italic)
  ).map(({ bold, family, italic, latin, url }) => ({
    bold,
    family,
    italic,
    url: (!full && latin) || url,
  }));
}

/** The faces a viewer of `bytes` can need (`pptxDeckFaces`); a deck that is
 * not a readable package fails here, as it would in the engine. */
export async function loadPptxDeckFonts(
  bytes: Uint8Array
): Promise<PptxFontFace[]> {
  const decoder = new TextDecoder();
  const parts = Object.values(
    unzipSync(bytes, {
      filter: (file) =>
        file.name.startsWith('ppt/') && file.name.endsWith('.xml'),
    })
  ).map((part) => decoder.decode(part));
  const faces = pptxDeckFaces(parts);
  officeMark('fonts:faces', { count: faces.length });
  return Promise.all(faces.map(loadPptxFace));
}

async function loadFace({
  bold,
  family,
  italic,
  url,
}: PptxFaceSource): Promise<PptxFontFace> {
  const response = await fetch(url);
  if (!response.ok)
    throw new Error(`Font load failed: HTTP ${response.status}`);
  const buffer = await response.arrayBuffer();
  if (typeof FontFace !== 'undefined' && document.fonts) {
    const face = new FontFace(family, buffer.slice(0), {
      style: italic ? 'italic' : 'normal',
      weight: bold ? '700' : '400',
    });
    await face.load();
    document.fonts.add(face);
  }
  return {
    bold,
    bytes: new Uint8Array(buffer),
    family,
    italic,
  };
}
