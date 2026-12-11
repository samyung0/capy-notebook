import { getOfficeRuntimeConfig } from './officeRuntimeConfig';

/** The Office frame's files the build lists (vite-office-prefetch.ts). */
export interface OfficePrefetchList {
  /** What the frame's page loads before its script runs. */
  boot: string[];
  /** A deck viewer's code, engine and faces, past the boot. */
  pptx: string[];
}

let list: OfficePrefetchList | null | undefined;
const started = new Set<string>();

/**
 * Fetches the Office frame's files into the HTTP cache before the frame asks
 * for them: its boot and, for a deck, the viewer's code, engine and faces,
 * as the build lists them in the page (vite-office-prefetch.ts; none in
 * development). The frame's host is the app's site, which Chrome keys its
 * cache by, so the frame's own requests are answered from it; only a
 * credentialed no-cors fetch is, as the frame's same-origin requests are
 * credentialed (an anonymous CORS fetch is cached apart; bench/app-load
 * 2026-12-07). Each file once per page.
 */
export function prefetchOfficeRuntime(
  deck: boolean,
  priority: RequestPriority = 'auto'
) {
  list ??= readList();
  const { error, origin } = getOfficeRuntimeConfig();
  if (!list || error) return;
  for (const path of deck ? [...list.boot, ...list.pptx] : list.boot) {
    if (started.has(path)) continue;
    started.add(path);
    fetch(new URL(path, origin), {
      credentials: 'include',
      mode: 'no-cors',
      priority,
    }).catch(() => started.delete(path));
  }
}

function readList(): OfficePrefetchList | null {
  const text = document.getElementById('office-prefetch')?.textContent;
  return text ? (JSON.parse(text) as OfficePrefetchList) : null;
}
