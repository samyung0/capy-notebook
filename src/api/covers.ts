import { fitImageOffThread } from '@/lib/fitImageOffThread';
import { uploadDirect } from './directUpload';

/** What may carry an uploaded cover image (Epo 2026-12-05), each through
 * its own cover-uploads route: a workspace's owners and editors, a bank's
 * owner, a note's, quiz's or flashcard set's editors (a note's is its
 * banner, Epo 2026-12-08). */
export interface CoverTarget {
  id: string;
  kind: 'workspace' | 'bank' | 'note' | 'quiz' | 'flashcards';
}

/** A cover image's long side: a 267px card and the picker's 400px frame at
 * 2x, with room to crop a tall photo; the server keeps no smaller copy. */
const COVER_MAX_SIDE = 1600;
/** A new cover's cap after fitting, as in Limits.EditorAssetBytes. */
const COVER_MAX_BYTES = 1024 ** 2;

/** Shrinks a picked image for a cover off the main thread: WebP, JPEG where
 * the browser has no WebP encoder; an unreadable or oversized one is refused
 * with its copy. */
export const fitCoverImage = (picked: File) =>
  fitImageOffThread(picked, COVER_MAX_BYTES, { maxSide: COVER_MAX_SIDE });

export const fitWorkspaceIcon = (picked: File) =>
  fitImageOffThread(picked, COVER_MAX_BYTES, { maxSide: 256 });

function coverUploadsPath(target: CoverTarget) {
  const id = encodeURIComponent(target.id);
  switch (target.kind) {
    case 'workspace':
      return `/workspaces/${id}/cover-uploads`;
    case 'bank':
      return `/item-banks/${id}/cover-uploads`;
    default:
      return `/materials/${id}/cover-uploads`;
  }
}

/** Uploads a fitted cover image straight to the bucket, as editor images go
 * (uploadDirect), and answers its asset id, which the item's cover names.
 * The uploader pays for it. */
export async function uploadCoverImage(target: CoverTarget, file: File) {
  const { assetId } = await uploadDirect<{ assetId: string }>(
    coverUploadsPath(target),
    {
      contentType: file.type,
      name: file.name,
      purpose: 'cover',
      sizeBytes: file.size,
    },
    file
  );
  return assetId;
}
