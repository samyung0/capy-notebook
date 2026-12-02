import { api, isApiError, putToBucket } from './client';

/** A create call's answer: the presigned PUT to send the bytes with, or for
 * a source whose client id already made its file, that file. */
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

/** When an upload past its rate class may be sent: the create's 429
 * `upload_wait` names it. */
function uploadWaitUntil(error: unknown) {
  if (!isApiError(error) || error.code !== 'upload_wait') return null;
  const at = Date.parse(String(error.body?.notBefore));
  return Number.isNaN(at) ? null : at;
}

/** Resolves at `at`, or rejects with the signal's reason. */
function waitUntil(at: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(done, Math.max(0, at - Date.now()));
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
 * user's upload rate class is told when to send (`upload_wait`, Q282), and
 * the browser sends its create then; it never retries one itself. `onWaiting`
 * hears while it waits, and `onStarted` once the server holds the upload,
 * whose cancel then counts it in its batch; the PUT waits for it. The browser PUTs the bytes and
 * calls complete, which verifies them and opens the file or asset. A source
 * whose client id already made its file gets that file back with no upload.
 * When the PUT or the complete fails, or the user removes the upload, the
 * upload is cancelled first, so its reservation goes at once. */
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
      const at = uploadWaitUntil(error);
      if (at === null) throw error;
      onWaiting?.(true);
      try {
        await waitUntil(at, signal);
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
    await putToBucket(
      { headers: start.headers ?? {}, url: start.url ?? '' },
      body,
      onProgress,
      signal
    );
    return await api.post<T>(`${upload}/complete`);
  } catch (error) {
    // An upload left open would hold its reservation until it expired; a
    // failed cancel leaves it to that.
    const reason = signal?.reason === uploadRemoved ? '?reason=removed' : '';
    await api.del(upload + reason).catch(() => undefined);
    throw error;
  }
}

/** A source upload's client id (Epo 2026-12-02): the SHA-256 of its
 * destination and the picked file's name, size and last-modified time, so
 * the same file added to the same place again names the same upload. */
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
