import {
  AssetGone,
  holdAsset,
  type LoadedAsset,
  loadAsset,
} from '@/features/materials/assetLoader';
import { fromBase64, toBase64 } from './base64';
import type { BoardImages } from './boardImages';

/** A board kept as a material's `board` editor asset: its saved document gzipped
 * (a drawn sample answer, Q3; a quiz's drawn canvas, Epo 2026-11-23). Fetched
 * and inflated in the browser. */

export const gzipBoard = (doc: string) =>
  new Response(
    new Blob([fromBase64(doc) as Uint8Array<ArrayBuffer>])
      .stream()
      .pipeThrough(new CompressionStream('gzip'))
  ).arrayBuffer();

export const boardFile = (packed: ArrayBuffer, name: string) =>
  new File([packed], name, { type: 'application/gzip' });

/** Boards this tab holds apart from the loader, by asset id, base64: one
 * uploaded here (shown from the document in hand), and a shared page's, read
 * from its own asset route. */
const fetched = new Map<string, Promise<string>>();

/** A board just uploaded as `assetId`: shown from the document in hand. */
export const rememberBoardAsset = (assetId: string, doc: string) =>
  fetched.set(assetId, Promise.resolve(doc));

/** Boards read through the loader, by the file it gave: the file is the same
 * object while a view holds it, so it is inflated once, and checked each time. */
const inflated = new WeakMap<Blob, Promise<string>>();

const inflate = async (packed: Blob) =>
  toBase64(
    new Uint8Array(
      await new Response(
        packed.stream().pipeThrough(new DecompressionStream('gzip'))
      ).arrayBuffer()
    )
  );

/** A board asset's document, base64, as `mountDrawingBoard` takes it: from
 * `url` where the page names one (a shared page's asset route), else through
 * the loader (assetLoader.ts), checked as any asset is. A failure is fetched
 * again on the next ask, not retried here. */
export function boardFromAsset(assetId: string, url?: string): Promise<string> {
  const held = fetched.get(assetId);
  if (held) return held;
  if (!url)
    return loadAsset(assetId).then(({ blob }) => {
      if (!blob) throw new Error('board asset without a file');
      let doc = inflated.get(blob);
      if (!doc) {
        doc = inflate(blob);
        inflated.set(blob, doc);
      }
      return doc;
    });
  const board = fetch(url).then(async (response) => {
    if (!response.ok)
      throw new Error(`board asset fetch failed: ${response.status}`);
    return inflate(await response.blob());
  });
  board.catch(() => fetched.delete(assetId));
  fetched.set(assetId, board);
  return board;
}

/** A picture on a question's canvas (Epo 2026-12-10, P8): its image asset's
 * file, from `url` where the page names one (a shared page's asset route),
 * else through the loader (assetLoader.ts). A failure is fetched again on the
 * board's next ask, not retried here. */
export async function pictureFromAsset(
  assetId: string,
  url?: string
): Promise<Blob> {
  if (!url) {
    const { blob } = await loadAsset(assetId);
    if (!blob) throw new Error('picture asset without a file');
    return blob;
  }
  const response = await fetch(url);
  if (!response.ok)
    throw new Error(`picture asset fetch failed: ${response.status}`);
  return response.blob();
}

/** A board whose images are its material's `image` editor assets, uploaded at
 * once as a note's are (the workspace canvas, Epo 2026-11-09): the uploader pays,
 * the plan's image cap and a full storage refuse, and the Files page lists them.
 * `listed` are the material's image assets as the server lists them, a trashed one
 * included: those, and the ones stored here since, are never stored again. An image
 * of another material (pasted from another canvas) is stored again as this one's.
 * The canvas's room says which images the board holds (its projection), so one
 * taken off the board is trashed and one put back is restored with no word from
 * here. */
export function assetImages(
  materialId: string,
  listed: readonly string[],
  onRefused: (error: unknown) => void
): BoardImages {
  const own = new Set(listed);
  return {
    load: async (id) => {
      let asset: LoadedAsset;
      try {
        asset = await loadAsset(id);
      } catch (error) {
        // No such asset for this reader: a hash never uploaded (a peer's image
        // still going up), a deleted image, or one of this canvas's the pruner
        // trashed. Asked again by the next view of it.
        if (error instanceof AssetGone) return null;
        throw error;
      }
      if (asset.purpose !== 'image' || !asset.blob) return null;
      return {
        file: asset.blob,
        foreign: asset.materialId !== materialId,
      };
    },
    onRefused,
    store: async (file, onProgress) => {
      const { uploadEditorAsset } = await import('@/api/editorAssets');
      const asset = await uploadEditorAsset(materialId, file, 'image', {
        onProgress,
      });
      own.add(asset.assetId);
      return { bytes: asset.sizeBytes, id: asset.assetId };
    },
    stored: (id) => own.has(id),
    watch: (id, onGone) => holdAsset(id, undefined, onGone),
  };
}
