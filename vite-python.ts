import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import type { Plugin } from 'vite';

// The uncompressed CPython module exceeds the static asset size limit.
// Emit a hashed compressed asset only in the worker build.
export function pythonWasm(): Plugin {
  const request = '@antonz/python-wasi/dist/python.wasm?url';
  const id = '\0python-wasi';
  return {
    apply: 'build',
    enforce: 'pre',
    load(source) {
      if (source !== id) return;
      const file = createRequire(import.meta.url).resolve(request.slice(0, -4));
      const ref = this.emitFile({
        name: 'python.wasm.bin',
        source: gzipSync(readFileSync(file)),
        type: 'asset',
      });
      return 'export default import.meta.ROLLUP_FILE_URL_' + ref;
    },
    name: 'python-wasi',
    resolveId(source) {
      if (source === request) return id;
    },
  };
}
