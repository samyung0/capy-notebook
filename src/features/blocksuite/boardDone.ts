import { clearTextMeasurements } from '@blocksuite/affine/gfx/text';
import { NoteDisplayMode } from '@blocksuite/affine/model';
import type { GfxBlockElementModel } from '@blocksuite/affine/std/gfx';

/** Whether Done draws `block` in its picture: not a note shown in the page only
 * (`displayMode: 'doc'`), which the canvas never shows and html2canvas copies as
 * nothing (a copy of no height, which `drawImage` refuses), as the server's
 * picture renderer (`collaboration-rs/crates/picture`) leaves it out. */
export const inPicture = (block: GfxBlockElementModel) =>
  !(
    block.flavour === 'affine:note' &&
    (block.props as { displayMode?: unknown }).displayMode ===
      NoteDisplayMode.DocOnly
  );

/** What a board does when faces finish loading: text it measured before that
 * took the fallback's sizes, which BlockSuite keeps (local change 93), so the
 * measurements go and the canvas draws again. Done's picture is then the same
 * whenever it is taken. */
export const remeasureOnFonts = (redraw: () => void) => () => {
  clearTextMeasurements();
  redraw();
};

/** A pasted image to draw: its first frame, an animated GIF's or WebP's too,
 * whatever frame the page shows (Epo 2026-12-10, plan §5a), as the picture
 * renderer draws it, turned upright by its EXIF orientation as an `<img>` is.
 * An SVG, which createImageBitmap can't decode from a file and which has no
 * frames, as the page draws it. None for a file that won't decode (a readable
 * header over a broken body): Done draws it as a missing picture and saves,
 * as the renderer does (`picture` `kinds/image.rs`; Epo 2026-12-10, a board
 * never fails on a picture it cannot load). */
export async function decodePicture(
  file: Blob
): Promise<CanvasImageSource | null> {
  if (file.type !== 'image/svg+xml')
    return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(
      () => null
    );
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    return await image.decode().then(
      () => image,
      () => null
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}
