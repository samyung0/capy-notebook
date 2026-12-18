import { anonymousBoardUrl } from '@/api/anonymous';
import {
  AssetGone,
  boardUpload,
  holdAsset,
  type LoadedAsset,
  loadAsset,
} from '@/features/materials/assetLoader';
import { linkedPicture, modelAsset, sharedPicture } from '@/lib/modelPicture';
import { toBase64 } from './base64';
import type { BoardImages } from './boardImages';
import type { BoardJson } from './boardJson';

/** A board kept as a material's `board` editor asset (a drawn sample answer,
 * Q3; a quiz's drawn canvas, Epo 2026-11-23): board JSON in the asset's row
 * (Epo 2026-12-12), read as the saved document the board mounts from. */

// Only concurrent readers of the same shared URL share a download.
const pending = new Map<string, Promise<string>>();

// A held file needs converting only once. Load Yjs only when opening a board.
const built = new WeakMap<Blob, Promise<string>>();
export function beginBoardUpload() {
  const saved = boardUpload();
  return (id: string, json: BoardJson, doc: string) => {
    const blob = new Blob([JSON.stringify(json)], { type: 'application/json' });
    built.set(blob, Promise.resolve(doc));
    saved(id, blob);
  };
}

async function build(json: BoardJson) {
  const { boardFromJson } = await import('./boardJson');
  return toBase64(boardFromJson(json));
}

async function fromFile(blob: Blob) {
  return build(JSON.parse(await blob.text()));
}

export function boardFromAsset(assetId: string, url?: string): Promise<string> {
  if (!url)
    return loadAsset(assetId).then(({ blob }) => {
      if (!blob) throw new Error('board asset without a file');
      let doc = built.get(blob);
      if (!doc) {
        doc = fromFile(blob);
        built.set(blob, doc);
      }
      return doc;
    });
  const route = anonymousBoardUrl(url);
  const held = pending.get(route);
  if (held) return held;
  const board = fetch(route)
    .then(async (response) => {
      if (!response.ok)
        throw new Error(`board asset fetch failed: ${response.status}`);
      return build(await response.json());
    })
    .finally(() => pending.delete(route));
  pending.set(route, board);
  return board;
}

/** A shared page supplies its own URL. A signed-in picture uses the device cache. */
export async function pictureFromAsset(
  assetId: string,
  url?: string
): Promise<Blob> {
  if (!url) {
    const { blob, sizeBytes } = await loadAsset(assetId);
    if (!blob) throw new Error('picture asset without a file');
    return linkedPicture(blob, assetId, sizeBytes);
  }
  const response = await fetch(url);
  if (!response.ok)
    throw new Error(`picture asset fetch failed: ${response.status}`);
  const blob = await response.blob();
  return modelAsset(assetId) ? sharedPicture(blob, assetId, url) : blob;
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
        file: await linkedPicture(asset.blob, id, asset.sizeBytes),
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
