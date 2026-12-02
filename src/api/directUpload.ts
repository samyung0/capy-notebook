import { api, isApiError, putToBucket } from './client';

/** A create call's answer: the presigned PUT to send the bytes with, or for
 * a source whose client id already made its file, that file. An empty file's
 * upload has no PUT: the server writes its empty object itself. */
interface UploadStart<T> {
  file?: T;
  headers?: Record<string, string>;
  method?: string;
  uploadId?: string;
  url?: string;
}

/** The abort reason of an upload the user removed (removeSourceTransfer):
 * its upload is cancelled as removed, so its batch counts it as removed. */
export const uploadRemoved = new DOMException(
  'The upload was removed.',
  'AbortError'
);

/** At most this much is added to an upload's wait at random, so rows told
 * the same wait do not all send at once. */
const UPLOAD_WAIT_JITTER_MS = 1000;

/** How long an upload past its rate class waits before it is sent: the
 * create's 429 `upload_wait` names a wait from now (`waitMs`), never a time,
 * since this clock need not match the server's. */
function uploadWaitMs(error: unknown) {
  if (!isApiError(error) || error.code !== 'upload_wait') return null;
  const wait = Number(error.body?.waitMs);
  if (!Number.isFinite(wait) || wait <= 0) return null;
  return wait + Math.random() * UPLOAD_WAIT_JITTER_MS;
}

/** Resolves after `ms`, or rejects with the signal's reason. */
function wait(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener('abort', stop);
      resolve();
    }
    function stop() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener('abort', stop, { once: true });
  });
}

/** Uploads straight to the bucket (Epo 2026-12-02). The create call carries
 * the upload's metadata: the server checks it, reserves storage and answers
 * a presigned PUT, so a refused upload sends no bytes. An upload past the
 * user's upload rate class is told how long to wait (`upload_wait`, Q282),
 * and the browser sends its create then; it never retries one itself.
 * `onWaiting` hears while it waits, and `onStarted` once the server holds the
 * upload, whose cancel then counts it in its batch; the PUT waits for it. The
 * browser PUTs the bytes and calls complete, which verifies them and opens
 * the file or asset. A source whose client id already made its file gets
 * that file back with no upload. When the PUT or the complete fails, or the
 * user removes the upload, the upload is cancelled first, so its reservation
 * goes at once; a cancel that never reached the server is sent again once
 * the browser is back online. A complete answered `upload_completing`
 * (another complete of the same upload is finishing it) cancels nothing:
 * the caller shows it as still finishing. */
export async function uploadDirect<T>(
  uploadsPath: string,
  metadata: object,
  body: Blob,
  {
    onProgress,
    onStarted,
    onWaiting,
    signal,
  }: {
    onProgress?: (pct: number) => void;
    onStarted?: () => void | Promise<void>;
    onWaiting?: (waiting: boolean) => void;
    signal?: AbortSignal;
  } = {}
): Promise<T> {
  let start: UploadStart<T> | undefined;
  while (!start) {
    if (signal?.aborted) throw signal.reason;
    try {
      // Not aborted: an upload the server opened is cancelled once it
      // answers (below), so a removed file is counted once.
      start = await api.post<UploadStart<T>>(uploadsPath, metadata);
    } catch (error) {
      const ms = uploadWaitMs(error);
      if (ms === null) throw error;
      onWaiting?.(true);
      try {
        await wait(ms, signal);
      } finally {
        onWaiting?.(false);
      }
    }
  }
  await onStarted?.();
  if (start.file) return start.file;
  const upload = `${uploadsPath}/${encodeURIComponent(start.uploadId ?? '')}`;
  try {
    if (signal?.aborted) throw signal.reason;
    if (start.url)
      await putToBucket(
        { headers: start.headers ?? {}, url: start.url },
        body,
        onProgress,
        signal
      );
    return await api.post<T>(`${upload}/complete`);
  } catch (error) {
    if (!isUploadCompleting(error))
      await cancelUpload(
        upload + (signal?.reason === uploadRemoved ? '?reason=removed' : '')
      );
    throw error;
  }
}

/** Whether a complete was answered that another complete of the same upload
 * is finishing it (a file added again while its first complete ran). */
export function isUploadCompleting(error: unknown) {
  return isApiError(error) && error.code === 'upload_completing';
}

/** Cancels an upload, which would otherwise hold its reservation and its
 * open-upload place until it expired (1 h). A cancel that got no answer
 * (offline) is sent once more when the browser is next online; one the server
 * answered, even refusing it, is left at that. */
async function cancelUpload(path: string) {
  try {
    await api.del(path);
  } catch (error) {
    if (isApiError(error)) return;
    window.addEventListener(
      'online',
      () => {
        api.del(path).catch(() => undefined);
      },
      { once: true }
    );
  }
}

/** A source upload's client id (Epo 2026-12-02): the SHA-256 of its
 * destination (a workspace and its topic, or a paper or hand-in) and the
 * picked file's name, size and last-modified time, so the same file added to
 * the same place again names the same upload. */
export async function sourceClientUploadId(
  destination: readonly (string | null | undefined)[],
  picked: File
) {
  const key = JSON.stringify([
    ...destination.map((part) => part ?? ''),
    picked.name,
    picked.size,
    picked.lastModified,
  ]);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(key)
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}
