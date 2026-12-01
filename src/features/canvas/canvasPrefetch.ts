import { USE_MSW } from '@/api/auth';

type Part = 'board' | 'pages';
const fetched = new Set<Part>();

/** Fetches the canvas's script and style files into the browser's cache once
 * per page load, so a first canvas open finds them there (Epo 2026-11-30,
 * "Yes, with prefetch", then "yes sure" to the canvas pages' own code).
 * `<link rel="prefetch">` fetches at the lowest priority and evaluates
 * nothing: the board's own import runs its code when a board mounts
 * (useCanvasBoard), a page's import when it opens. The build lists the files
 * in index.html (`#canvas-files`, vite-canvas-files.ts); the dev server lists
 * none. None under MSW or in the benches' builds, whose measures would
 * include it.
 *
 * Vite's preload helper skips a file a `<link>` on the page already names
 * by its path, so the links name each file by its full URL: a canvas opened
 * before they finished still preloads its files at full priority. A browser
 * that does not prefetch (Safari) gets no links at all. */
function prefetch(part: Part) {
  if (
    fetched.has(part) ||
    USE_MSW ||
    import.meta.env.VITE_BENCH_ROUTES === 'true'
  )
    return;
  fetched.add(part);
  const listed = document.getElementById('canvas-files')?.textContent;
  if (!listed) return;
  if (!document.createElement('link').relList.supports('prefetch')) return;
  for (const file of (JSON.parse(listed) as Record<Part, string[]>)[part]) {
    const link = document.createElement('link');
    link.rel = 'prefetch';
    link.href = new URL(
      `${import.meta.env.BASE_URL}${file}`,
      location.href
    ).href;
    document.head.append(link);
  }
}

/** The drawing board's files: a Canvas link or rail item under the pointer
 * or focus, whose own preload loads its page's code but not the board's. */
export const prefetchBoard = () => prefetch('board');

/** The board's files and the canvas pages' own: the signed-in shell, once
 * idle. */
export function prefetchCanvas() {
  prefetch('board');
  prefetch('pages');
}
