import { fromBase64 } from '@/features/blocksuite/base64';

/** KaTeX's faces as WOFF2 in base64, written in by the build (scripts/build-mcp-viewer.ts). */
declare const KATEX_FONTS: {
  family: string;
  style: string;
  weight: string;
  woff2: string;
}[];

/** Adds KaTeX's faces to the page from their bytes and waits for them. An MCP host's
 * default CSP sets no font-src, so `@font-face` loads nothing, not even a data:
 * address; a face made from bytes isn't a fetch. A face that fails leaves its glyphs
 * to the browser's fallback. */
export function loadKatexFonts() {
  return Promise.allSettled(
    KATEX_FONTS.map(({ family, style, weight, woff2 }) => {
      // A fresh array, never a shared buffer.
      const bytes = fromBase64(woff2) as Uint8Array<ArrayBuffer>;
      const face = new FontFace(family, bytes, { style, weight });
      document.fonts.add(face);
      return face.load();
    })
  );
}
