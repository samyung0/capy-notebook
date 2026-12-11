import { PLAN_LIMITS } from '@/features/billing/planLimits';
import { m } from '@/i18n';
import { CopyError } from '@/lib/errors';
import { fitImageOffThread } from '@/lib/fitImageOffThread';
import { api } from './client';
import { uploadDirect } from './directUpload';
import { materialQuery } from './hooks';
import { DRAWING_BOARD_MAX } from './limits.generated';
import { queryClient } from './queryClient';

/** A note's media are images and audio only (Epo 2026-10-15). */
export type EditorAssetPurpose = 'image' | 'audio';
/** What may be uploaded: a note's media, and a quiz's drawn sample answer's
 * gzipped board (Q3). */
type UploadPurpose = EditorAssetPurpose | 'board';

export interface EditorAsset {
  assetId: string;
  completedAt?: string;
  contentType: string;
  createdAt: string;
  name: string;
  purpose: EditorAssetPurpose;
  sizeBytes: number;
  status: 'ready';
  workspaceId: string;
}

export interface ResolvedEditorAsset {
  assetId: string;
  contentType: string;
  expiresAt: string;
  /** The material the asset belongs to; a note's own images name it. */
  materialId?: string;
  name: string;
  purpose: EditorAssetPurpose;
  sizeBytes: number;
  url: string;
}

/** An asset belongs to the material it is added to and bills its uploader
 * (M16). The server picks the scope. */
const uploadsPath = (materialId: string) =>
  `/materials/${encodeURIComponent(materialId)}/editor-assets/uploads`;

/** A bank question's images and boards go up through its bank (Epo
 * 2026-12-08) and wait for the question's Save, which makes them its own. */
const bankQuestionUploadsPath = (bankId: string) =>
  `/item-banks/${encodeURIComponent(bankId)}/question-uploads`;

export interface EditorAssetUploadOptions {
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
}

/** Editor assets upload at most this many at once, through one queue the
 * whole tab shares (a paste of many images, a note's media, a board's), as
 * sources do (SOURCE_UPLOAD_CONCURRENCY): each upload holds one of the
 * server's 8 open uploads a person has (Epo 2026-12-02) from its create to
 * its complete, and this keeps normal use clear of that cap. */
const EDITOR_ASSET_UPLOAD_CONCURRENCY = 3;

let uploading = 0;
const queued: (() => void)[] = [];

/** Takes one of the queue's places, waiting for one to free, or rejects
 * with the signal's reason once it aborts. */
function takeUploadPlace(signal?: AbortSignal) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (uploading < EDITOR_ASSET_UPLOAD_CONCURRENCY) {
    uploading += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    function take() {
      signal?.removeEventListener('abort', leave);
      resolve();
    }
    function leave() {
      queued.splice(queued.indexOf(take), 1);
      reject(signal?.reason);
    }
    queued.push(take);
    signal?.addEventListener('abort', leave, { once: true });
  });
}

/** Hands a freed place to the next upload waiting, or gives it up. */
function freeUploadPlace() {
  const next = queued.shift();
  if (next) next();
  else uploading -= 1;
}

/** The reader's plan cap, by purpose: what they add is charged to them. The
 * editors already hold the material, so this reads the cache. */
async function editorAssetMaxBytes(materialId: string, purpose: UploadPurpose) {
  // A board's cap is a drawing's, whatever the plan.
  if (purpose === 'board') return DRAWING_BOARD_MAX;
  const { audioMaxBytes, imageMaxBytes } = await queryClient.ensureQueryData(
    materialQuery(materialId)
  );
  return purpose === 'image' ? imageMaxBytes : audioMaxBytes;
}

// Uploads the file straight to the bucket, and the complete call verifies it
// and returns only stable metadata (Epo 2026-12-02); at most
// EDITOR_ASSET_UPLOAD_CONCURRENCY run at once, the rest waiting their turn.
// Plate documents should persist assetId, never a resolved short-lived URL.
// An image is compressed first, off the main thread; a file still over the
// cap is refused before anything is sent (Epo 2026-10-22), naming the limit.
// The server checks the cap again. The stored file takes the compressor's
// extension, but the asset comes back with the name the user picked, which a
// note's image shows as its alt text (Q371).
export async function uploadEditorAsset(
  materialId: string,
  picked: File,
  purpose: UploadPurpose,
  options: EditorAssetUploadOptions = {}
): Promise<EditorAsset> {
  return uploadAsset(
    uploadsPath(materialId),
    await editorAssetMaxBytes(materialId, purpose),
    picked,
    purpose,
    options
  );
}

/** A bank question's image or board (Epo 2026-12-08), through its bank. An
 * image's cap is 2 MiB on every plan, a board's a drawing's. */
export function uploadBankQuestionAsset(
  bankId: string,
  picked: File,
  purpose: 'image' | 'board',
  options: EditorAssetUploadOptions = {}
): Promise<EditorAsset> {
  return uploadAsset(
    bankQuestionUploadsPath(bankId),
    purpose === 'board' ? DRAWING_BOARD_MAX : PLAN_LIMITS.free.imageMaxBytes,
    picked,
    purpose,
    options
  );
}

async function uploadAsset(
  path: string,
  maxBytes: number,
  picked: File,
  purpose: UploadPurpose,
  options: EditorAssetUploadOptions
): Promise<EditorAsset> {
  const file =
    purpose === 'image' ? await fitImageOffThread(picked, maxBytes) : picked;
  if (file.size > maxBytes)
    throw new CopyError(
      m.editor_import_too_large({ mb: Math.round(maxBytes / 1024 / 1024) })
    );
  const metadata = {
    contentType: file.type,
    name: file.name,
    purpose,
    sizeBytes: file.size,
  };
  await takeUploadPlace(options.signal);
  try {
    const asset = await uploadDirect<EditorAsset>(path, metadata, file, {
      onProgress: options.onProgress,
      signal: options.signal,
    });
    return { ...asset, name: picked.name };
  } finally {
    freeUploadPlace();
  }
}

/** Deletes one of the caller's assets: a board uploaded for a save that then
 * failed (the workspace canvas), so it stops being charged. */
export const deleteEditorAsset = (assetId: string) =>
  api.del<void>(`/editor-assets/${encodeURIComponent(assetId)}`);

/** One asset's answer to `check`: readable with a fresh link, or not (missing,
 * not ready, trashed for this reader, or refused). */
export type CheckedEditorAsset =
  | ({ readable: true } & ResolvedEditorAsset)
  | { assetId: string; readable: false };

/** The most ids one `check` takes. */
export const EDITOR_ASSET_CHECK_MAX = 200;

/** Whether the caller may read each asset, with a fresh link for each it may,
 * in the order asked (duplicates dropped): many at once, as a canvas opens or
 * the 5-minute recheck runs (assetLoader.ts). */
export function checkEditorAssets(ids: string[], signal?: AbortSignal) {
  return api.post<{ assets: CheckedEditorAsset[] }>(
    '/editor-assets/check',
    { ids },
    { signal }
  );
}

// One asset's link, for opening the original in a tab; the views load through
// `checkEditorAssets` (assetLoader.ts).
export function resolveEditorAsset(assetId: string, signal?: AbortSignal) {
  return api.get<ResolvedEditorAsset>(
    `/editor-assets/${encodeURIComponent(assetId)}/resolve`,
    {
      signal,
    }
  );
}
