import { m } from '@/i18n';
import { CopyError } from '@/lib/copyError';
import { ImageUnreadableError, imageLimit } from '@/lib/fitImage';
import { pngFromSvg } from '@/lib/svgImage';
import { hasModel } from './modelPicture';

export interface FitRequest {
  file: File;
  maxBytes: number;
  /** The long side, when smaller than the gateway's. */
  maxSide?: number;
  /** The file is an SVG drawn as a PNG, which stays PNG (Q364). */
  png: boolean;
  /** The first lossy encode's quality, when not fitImage's own. */
  quality?: number;
}

export type FitResponse =
  | { file: File }
  | { code: 'unreadable' | 'too_large' | 'failed' };

/** fitImage for a note, quiz, flashcard or bank image in its own worker, so
 * a large photo's decode and colour scan stay off the main thread (Q348,
 * review N5); an SVG is drawn as a PNG first, on the page (Q364). An image no
 * decoder reads or no size fits is refused with its copy. Aborting `signal`
 * stops the worker and rejects with its reason. */
export async function fitImageOffThread(
  picked: File,
  maxBytes: number,
  {
    maxSide,
    quality,
    signal,
  }: { maxSide?: number; quality?: number; signal?: AbortSignal } = {}
) {
  if (await hasModel(picked)) {
    signal?.throwIfAborted();
    if (picked.size > maxBytes)
      throw new CopyError(
        m.editor_import_too_large({ mb: Math.round(maxBytes / 1024 / 1024) })
      );
    return picked;
  }
  const png = await pngFromSvg(picked).catch((error: unknown) => {
    throw error instanceof ImageUnreadableError
      ? new CopyError(m.image_unreadable())
      : error;
  });
  const file = png ?? picked;
  signal?.throwIfAborted();
  return new Promise<File>((resolve, reject) => {
    const worker = new Worker(
      new URL('./fitImage.worker.ts', import.meta.url),
      {
        name: 'fit-image',
        type: 'module',
      }
    );
    const stop = () => {
      worker.terminate();
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => {
      stop();
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
    worker.onmessage = ({ data }: MessageEvent<FitResponse>) => {
      stop();
      if ('file' in data) return resolve(data.file);
      reject(
        data.code === 'unreadable'
          ? new CopyError(m.image_unreadable())
          : data.code === 'too_large'
            ? new CopyError(m.image_too_large({ limit: imageLimit(maxBytes) }))
            : new Error('image compression failed')
      );
    };
    worker.onerror = () => {
      stop();
      reject(new Error('image compression failed'));
    };
    worker.postMessage({
      file,
      maxBytes,
      maxSide,
      png: png !== null,
      quality,
    } satisfies FitRequest);
  });
}
