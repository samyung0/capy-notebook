import { HttpResponse, http } from 'msw';
import type { CoverConfig, EditorAssetItem } from '@/api/types';
import {
  cancelMockUpload,
  openMockUpload,
  takeMockUpload,
} from './directUploads';
import cellsUrl from './fixtures/covers/cells.jpg?url';
import hillsUrl from './fixtures/covers/hills.jpg?url';
import wavesUrl from './fixtures/covers/waves.jpg?url';

/* Card covers (Epo 2026-12-05) as the gateway keeps them: an image cover
   names its image's asset and reads fill in its link (httpapi/covers.go).
   The demo set's images are generated abstract art; an upload's is its
   bytes as an object URL, which lasts as long as the tab, as the mock's
   data does. */

const coverImages = new Map<string, string>([
  ['asset_cover_cells', cellsUrl],
  ['asset_cover_hills', hillsUrl],
  ['asset_cover_waves', wavesUrl],
  // The caller's own upload, on their set (db.ts) and in Files (coverEmbed).
  ['asset_cover_own', cellsUrl],
]);

export const iconImageUrl = (id?: string) =>
  id ? coverImages.get(id) : undefined;

/** A deleted cover image: covers naming it read without a link from then on. */
export const forgetCoverImage = (assetId: string) =>
  coverImages.delete(assetId);

/** A cover as reads answer it: an image cover with its link, none once its
 * image is unknown (the card then shows its default look). */
export function signedCover(cover?: CoverConfig): CoverConfig | undefined {
  if (!cover) return;
  const { imageUrl: _link, ...stored } = cover;
  const url =
    stored.style === 'image' ? coverImages.get(stored.asset ?? '') : undefined;
  return url ? { ...stored, imageUrl: url } : stored;
}

/** One of the demo images as a cover, cropped around (x, y). */
export const demoImageCover = (
  image: 'cells' | 'hills' | 'own' | 'waves',
  color: string,
  x: number,
  y: number
): CoverConfig => ({
  asset: `asset_cover_${image}`,
  color,
  imageUrl: coverImages.get(`asset_cover_${image}`),
  style: 'image',
  x,
  y,
});

/** Quiz and flashcard set covers by material id: the mock's material rows
 * carry none of their own. */
export const materialCovers = new Map<string, CoverConfig>();

/** A write's cover: `cover` replaces it, `clearCover` removes it, neither
 * keeps `current`. */
export function coverWrite(
  body: { clearCover?: boolean; cover?: CoverConfig },
  current?: CoverConfig
) {
  if (body.clearCover) return;
  return body.cover ? signedCover(body.cover) : current;
}

/** A material's cover write, kept in materialCovers. */
export function writeMaterialCover(
  id: string,
  body: { clearCover?: boolean; cover?: CoverConfig }
) {
  const next = coverWrite(body, materialCovers.get(id));
  if (next) materialCovers.set(id, next);
  else materialCovers.delete(id);
}

/** A material's cover field for its reads, signed as each read is. */
export const materialCover = (id: string) => {
  const cover = signedCover(materialCovers.get(id));
  return cover ? { cover } : {};
};

/** The caller's cover image on Shared cell biology cards as the Files list
 * shows it: named after its set, deletable like an embed. */
export const coverEmbed: EditorAssetItem = {
  assetId: 'asset_cover_own',
  coverOf: 'flashcards',
  createdAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
  lostAccess: false,
  materialId: 'dk_shared',
  materialKind: 'flashcards',
  materialTitle: 'Shared cell biology cards',
  name: 'cells.webp',
  purpose: 'cover',
  sizeBytes: 186_400,
  workspaceName: '',
};

/** The three cover-uploads routes, each the editor-asset upload flow
 * (create, PUT to the mock bucket, complete answering the asset id). */
export const coverUploadHandlers = [
  '/api/workspaces/:id/cover-uploads',
  '/api/item-banks/:id/cover-uploads',
  '/api/materials/:id/cover-uploads',
].flatMap((path) => [
  http.post(path, async ({ request }) =>
    openMockUpload(
      (await request.json()) as { contentType: string; sizeBytes: number }
    )
  ),
  http.post(`${path}/:uploadId/complete`, ({ params }) => {
    const upload = takeMockUpload<{ contentType: string; name: string }>(
      String(params.uploadId)
    );
    if (upload instanceof Response) return upload;
    const assetId = `asset_cover_${crypto.randomUUID()}`;
    coverImages.set(assetId, URL.createObjectURL(upload.bytes));
    return HttpResponse.json(
      {
        assetId,
        completedAt: new Date().toISOString(),
        contentType: upload.metadata.contentType,
        createdAt: new Date().toISOString(),
        name: upload.metadata.name,
        purpose: 'cover',
        sizeBytes: upload.bytes.size,
        status: 'ready',
        workspaceId: '',
      },
      { status: 201 }
    );
  }),
  http.delete(`${path}/:uploadId`, ({ params }) =>
    cancelMockUpload(String(params.uploadId))
  ),
]);
