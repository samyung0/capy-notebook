import type { OfficeFormat } from '@/features/files/officeProtocol';

/**
 * What an Office View drew for one file's bytes, as the host keeps it on the
 * device (Q792 A; `pages/<sha>` in sourceCache.ts): a JSON head, then the
 * binary parts it lists, in order. A record holds for the release that drew it
 * (Q887 A), so a build without a release keeps and draws nothing. Another
 * release's or format's record, or one that fails to read, is a miss: the
 * file is laid out as before (Q885 A).
 */
const RELEASE = import.meta.env.VITE_RELEASE_SHA as string | undefined;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Head = { format: OfficeFormat; parts: number[]; release: string };

/** A record of `meta` and `parts` for this release, or null without one. */
export function encodeKept(
  format: OfficeFormat,
  meta: object,
  parts: readonly Uint8Array[] = []
): ArrayBuffer | null {
  if (!RELEASE) return null;
  const head = encoder.encode(
    JSON.stringify({
      ...meta,
      format,
      parts: parts.map((part) => part.byteLength),
      release: RELEASE,
    } satisfies Head)
  );
  let size = 4 + head.byteLength;
  for (const part of parts) size += part.byteLength;
  const record = new Uint8Array(size);
  new DataView(record.buffer).setUint32(0, head.byteLength);
  record.set(head, 4);
  let at = 4 + head.byteLength;
  for (const part of parts) {
    record.set(part, at);
    at += part.byteLength;
  }
  return record.buffer;
}

/** `record`'s head and parts when this release drew it for `format`. */
export function decodeKept<T extends object>(
  record: ArrayBuffer | undefined,
  format: OfficeFormat
): { meta: T; parts: Uint8Array<ArrayBuffer>[] } | null {
  if (!record || !RELEASE) return null;
  try {
    const length = new DataView(record).getUint32(0);
    const head = JSON.parse(
      decoder.decode(new Uint8Array(record, 4, length))
    ) as Head;
    if (head.release !== RELEASE || head.format !== format) return null;
    let at = 4 + length;
    const parts = head.parts.map((size) => {
      const part = new Uint8Array(record, at, size);
      at += size;
      return part;
    });
    return at === record.byteLength ? { meta: head as T & Head, parts } : null;
  } catch {
    return null;
  }
}

/** Resolves once the browser has shown the frame drawn now: a kept grid shows
 * before an open holds the main thread, and a record is made after a paint. */
export const afterPaint = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => setTimeout(resolve, 0))
  );
