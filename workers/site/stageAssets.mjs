import { access, cp, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { precompress } from '../precompress.mjs';

const [source, target] = process.argv.slice(2);
if (!source || !target || resolve(source) === resolve(target)) {
  throw new Error(
    'Usage: node workers/site/stageAssets.mjs <built dist> <new output directory>'
  );
}
await access(resolve(source, 'assets'));
// A new destination: only the hashed files and their headers, never the
// SPA's HTML.
await mkdir(target);
await cp(resolve(source, 'assets'), resolve(target, 'assets'), {
  recursive: true,
});
await cp(resolve(source, '_headers'), resolve(target, '_headers'));

// Scripts and stylesheets are stored only as `<name>.br` at brotli's maximum
// quality, which the assets Worker sends as they are (workers/site/assets.ts).
// Keep the list in step with PRECOMPRESSED there and run_worker_first in
// wrangler.assets.jsonc.
const files = await precompress(resolve(target, 'assets'), /\.(js|css)$/);
const sum = (key) => files.reduce((total, file) => total + file[key], 0);
process.stdout.write(
  `${files.length} scripts and stylesheets: ${sum('plain')} -> ${sum('packed')} bytes (br)\n`
);
