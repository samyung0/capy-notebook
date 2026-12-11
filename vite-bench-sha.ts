import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';

const SHA256_QUERY = /\?sha256$/;

/** `import sha from './file?sha256'`: in a bench build (VITE_BENCH_MSW), the
 * file's SHA-256 as hex, hashed once as the build loads it, so the mock file
 * links name their bytes as the gateway's do for every Office upload (Q889 A,
 * Q895 A). Every other build, the dev server and tests get `undefined`: their
 * links name none. */
export function benchSourceSha(bench: boolean): Plugin {
  return {
    enforce: 'pre',
    load(id) {
      if (!SHA256_QUERY.test(id)) return;
      if (!bench) return 'export default undefined;';
      const file = id.replace(SHA256_QUERY, '');
      this.addWatchFile(file);
      const sha = createHash('sha256').update(readFileSync(file)).digest('hex');
      return `export default ${JSON.stringify(sha)};`;
    },
    name: 'bench-source-sha',
  };
}
