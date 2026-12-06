import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants } from 'node:zlib';

const compress = promisify(brotliCompress);

/**
 * Replaces each file under `dir` whose name matches `pattern` with
 * `<name>.br` at brotli's maximum quality, for a Worker that sends it as
 * `Content-Encoding: br` (Cloudflare's static layer compresses on the fly at
 * about quality 4). Resolves to each file's name and sizes.
 */
export async function precompress(dir, pattern) {
  return Promise.all(
    (await readdir(dir, { recursive: true }))
      .filter((name) => pattern.test(name))
      .map(async (name) => {
        const file = resolve(dir, name);
        const bytes = await readFile(file);
        const packed = await compress(bytes, {
          params: {
            [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
            [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
          },
        });
        await writeFile(`${file}.br`, packed);
        await rm(file);
        return { name, packed: packed.length, plain: bytes.length };
      })
  );
}
