/**
 * The app hosts' `/assets/*` route (wrangler.assets.jsonc). The build's
 * content-hashed files are static asset hits cached for a year
 * (`public/_headers`), except scripts and stylesheets: staging
 * (stageAssets.mjs) stores those only as `<name>.br` at brotli's maximum
 * quality, and `run_worker_first` sends them here to go out as stored. The
 * static layer would compress them on the fly at about quality 4, and serve
 * Chrome zstd at about the same size: 17% more for the entry
 * (bench/app-load, 2026-12-06). A name no file matches gets a 404 no cache
 * keeps, never the SPA's index.html under the chunk's URL.
 */
interface AssetsEnv {
  ASSETS: Fetcher;
}

// The type each brotli file is served as, by the original's extension.
const PRECOMPRESSED = new Map([
  ['css', 'text/css'],
  ['js', 'text/javascript'],
]);

const missing = () =>
  new Response(null, {
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
    status: 404,
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const type = PRECOMPRESSED.get(
      url.pathname.slice(url.pathname.lastIndexOf('.') + 1)
    );
    if (!type || (request.method !== 'GET' && request.method !== 'HEAD'))
      return missing();
    // Read whole, with no validators or range whatever the request asks: a
    // full 200 or a miss.
    url.search = '';
    url.pathname += '.br';
    const asset = await env.ASSETS.fetch(new Request(url));
    if (asset.status !== 200) return missing();
    // The stored bytes go out as they are (`encodeBody`); Cloudflare's edge
    // decodes them for a client that does not accept br. A HEAD keeps the
    // body: the runtime sends only the headers.
    return new Response(asset.body, {
      encodeBody: 'manual',
      headers: {
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Content-Encoding': 'br',
        'Content-Type': type,
      },
    });
  },
} satisfies ExportedHandler<AssetsEnv>;
