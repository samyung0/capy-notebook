import { readFileSync } from 'node:fs';
import type { Rollup } from 'vite';
import { expect, it } from 'vitest';
import { alignArrays, unalignedArrays } from '../../../vite-mathlive';

const bundle = (files: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(files).map(([fileName, code]) => [
      fileName,
      fileName.endsWith('.js') && fileName.startsWith('assets/worker')
        ? { fileName, source: code, type: 'asset' }
        : { code, fileName, type: 'chunk' },
    ])
  ) as unknown as Rollup.OutputBundle;

it('stops a build that ships MathLive without the fenced-array fix', () => {
  for (const file of ['mathlive.min.mjs', 'mathlive-ssr.min.mjs']) {
    const shipped = readFileSync(`node_modules/mathlive/${file}`, 'utf8');
    expect(
      unalignedArrays(
        bundle({
          'assets/mathlive.js': alignArrays(shipped),
          'assets/worker-a.js': shipped,
          'index.js': 'export {}',
        })
      )
    ).toEqual(['assets/worker-a.js']);
  }
});
