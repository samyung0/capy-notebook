import boardFiles from 'virtual:board-files';
import { USE_MSW } from '@/api/auth';

let fetched = false;

/** Fetches the drawing board's script files (about 2.8 MB, 0.75 MB over the
 * wire) into the browser's cache once per page load, so a first canvas open
 * finds them there (Epo 2026-11-30, "Yes, with prefetch"). The signed-in
 * shell calls it once idle. `<link rel="prefetch">` fetches at the lowest
 * priority and evaluates nothing: the board's own import runs the code when
 * a board mounts (useCanvasBoard). None under MSW or in the benches' builds,
 * whose measures would include it. */
export function prefetchBoard() {
  if (fetched || USE_MSW || import.meta.env.VITE_BENCH_ROUTES === 'true')
    return;
  fetched = true;
  for (const file of boardFiles) {
    const link = document.createElement('link');
    link.rel = 'prefetch';
    link.href = `${import.meta.env.BASE_URL}${file}`;
    document.head.append(link);
  }
}
