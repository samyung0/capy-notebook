import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { Analysis, Query } from './service';

// Use the actual language services and the same local WASM as the browser.
let result: Analysis;
const worker: {
  onmessage?: (event: { data: Query }) => Promise<void>;
  postMessage: (data: Analysis) => void;
} = {
  postMessage(data) {
    result = data;
  },
};
beforeAll(async () => {
  vi.stubGlobal('self', worker);
  vi.stubGlobal('fetch', () => {
    const wasm = createRequire(import.meta.url).resolve(
      'pyrefly-wasm/pyrefly_wasm_bg.wasm'
    );
    return new Response(readFileSync(wasm));
  });
  await import('./service.worker');
});
afterAll(() => vi.unstubAllGlobals());

it.each([
  [
    'javascript',
    'function solve(input) { const x = "🦫" + missing; return input.toUp; }',
    'toUp',
    'toUpperCase',
  ],
  [
    'typescript',
    'function solve(input: string): string { const x = "🦫" + missing; return input.toUp; }',
    'toUp',
    'toUpperCase',
  ],
  [
    'python',
    'def solve(input):\n    x = "🦫" + missing\n    return input.up',
    'up',
    'upper',
  ],
] as const)(
  'completes string members and marks the original %s source',
  async (language, source, word, expected) => {
    const position = source.indexOf(word) + word.length;
    await worker.onmessage?.({ data: { id: 1, language, position, source } });
    expect(result.options?.map((o) => o.label)).toContain(expected);
    await worker.onmessage?.({ data: { id: 2, language, source } });
    expect(
      result.diagnostics?.map((d) => source.slice(d.from, d.to))
    ).toContain('missing');
  },
  30_000
);
