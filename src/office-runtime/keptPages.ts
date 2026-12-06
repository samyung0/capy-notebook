/**
 * What a DOCX View drew for one file's bytes, as the host keeps it on the
 * device (Q792 A, DOCX only since Q890 B; `pages/<sha>` in sourceCache.ts): a
 * JSON head, then the binary parts it lists, in order. A record holds for the
 * release that drew it (Q887 A), so a build without a release keeps and draws
 * nothing. Another release's record, or one that fails to read, is a miss: the
 * file is laid out as before (Q885 A).
 */
const RELEASE = import.meta.env.VITE_RELEASE_SHA as string | undefined;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Head = { parts: number[]; release: string };

/** A record of `meta` and `parts` for this release, or null without one. */
export function encodeKept(
  meta: object,
  parts: readonly Uint8Array[] = []
): ArrayBuffer | null {
  if (!RELEASE) return null;
  const head = encoder.encode(
    JSON.stringify({
      ...meta,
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

/** `record`'s head and parts when this release drew it. */
export function decodeKept<T extends object>(
  record: ArrayBuffer | undefined
): { meta: T; parts: Uint8Array<ArrayBuffer>[] } | null {
  if (!record || !RELEASE) return null;
  try {
    const length = new DataView(record).getUint32(0);
    const head = JSON.parse(
      decoder.decode(new Uint8Array(record, 4, length))
    ) as Head;
    if (head.release !== RELEASE) return null;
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
