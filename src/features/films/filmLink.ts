/** A file id as the app's routes carry it. */
const ID = /^[\w-]{1,64}$/;

/**
 * The file a slide picture's click link names, when it is one of this app's
 * own addresses for a file: `/files/<id>` or `/workspaces/<id>?file=<id>`, on
 * the page's own origin. Whether it is a film the reader can open is the
 * file's read to decide (todo-pptx-films.md).
 */
export function filmLinkFileId(link: string, origin: string): string | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.origin !== origin) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length === 2 && parts[0] === 'files' && ID.test(parts[1] ?? ''))
    return parts[1] ?? null;
  const file = url.searchParams.get('file');
  if (
    parts.length === 2 &&
    parts[0] === 'workspaces' &&
    ID.test(parts[1] ?? '') &&
    file &&
    ID.test(file)
  )
    return file;
  return null;
}

/** The link Insert › Manim film gives a film's picture. */
export const filmLink = (fileId: string, origin: string) =>
  `${origin}/files/${encodeURIComponent(fileId)}`;
