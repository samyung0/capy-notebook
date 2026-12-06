/**
 * This build's release (its deploy's revision), as the page's `capy-release`
 * meta names it. Not compiled in: a compiled release changes the bytes, and so
 * the file name, of the chunk holding it and of every chunk importing that one
 * on each deploy, and returning visitors download them all again
 * (bench/app-load, 2026-12-06). Undefined in a build without one (local dev
 * and MSW leave the meta's placeholder) and where there is no page (tests).
 */
const named = globalThis.document
  ?.querySelector<HTMLMetaElement>('meta[name="capy-release"]')
  ?.getAttribute('content');

export const RELEASE = named && !named.startsWith('%') ? named : undefined;
