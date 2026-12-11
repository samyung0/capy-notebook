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
