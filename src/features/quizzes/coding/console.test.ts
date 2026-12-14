import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { RunMessage, RunRequest, RunResult } from './run';

// Use both real WASM runtimes. Only the worker transport and asset fetch are local.
const rows: RunResult[] = [];
const worker: {
  onmessage?: (event: { data: RunRequest }) => Promise<void>;
  postMessage: (message: RunMessage) => void;
} = {
  postMessage(message) {
    if (message.type === 'result') rows.push(message.row);
  },
};
beforeAll(async () => {
  vi.stubGlobal('self', worker);
  vi.stubGlobal('fetch', () => {
    const wasm = createRequire(import.meta.url).resolve(
      '@antonz/python-wasi/dist/python.wasm'
    );
    return new Response(readFileSync(wasm));
  });
  await import('./coding.worker');
});
afterAll(() => {
  vi.unstubAllGlobals();
});

async function run(data: RunRequest) {
  rows.length = 0;
  await worker.onmessage?.({ data });
  return rows;
}

it('captures each JavaScript sample, keeping solve and console separate', async () => {
  const result = await run({
    debug: true,
    inputs: ['one', 'two'],
    language: 'javascript',
    source: `function solve(s) {
      console.log('input', s);
      console.warn(0);
      console.error({ok: false});
      return s;
    }`,
  });
  expect(result).toEqual(
    ['one', 'two'].map((s) => ({
      console: `input ${s}\n[warn] 0\n[error] {"ok":false}\n`,
      output: s,
    }))
  );
});

it('runs typed solutions with a fresh QuickJS context per case', async () => {
  const result = await run({
    debug: true,
    inputs: ['2', '5'],
    language: 'typescript',
    source: `let count: number = 0;
      function solve(input: string): string {
        console.log(++count);
        return String(Number(input)*2);
      }`,
  });
  expect(result).toEqual([
    { console: '1\n', output: '4' },
    { console: '1\n', output: '10' },
  ]);
}, 30_000);

it('reports TypeScript syntax errors on samples', async () => {
  const [row] = await run({
    debug: true,
    inputs: [''],
    language: 'typescript',
    source: 'function solve(input: ): string { return input; }',
  });
  expect(row).toMatchObject({
    detail: expect.stringContaining('solution.ts:1:'),
    output: null,
  });
}, 30_000);

it('keeps Python prints on an exception and clips long output without cutting the return value', async () => {
  const [failed, passed] = await run({
    debug: true,
    inputs: ['raise', 'answer'],
    language: 'python',
    source: `def solve(s):
    print(s, end=" ")
    if s == "raise":
        raise ValueError("oops")
    print("🦫" * 10000)
    return s`,
  });
  expect(failed).toMatchObject({
    console: 'raise ',
    error: 'exception',
    output: null,
  });
  expect(passed).toEqual({
    console: 'answer ' + '🦫'.repeat(4096 - 7),
    output: 'answer',
    truncated: true,
  });
});

it.each([
  [
    'javascript',
    'function solve(s) { console.log(s); if(s) throw new Error(s); return "" }',
  ],
  [
    'typescript',
    'function solve(s: string): string { console.log(s); if(s) throw new Error(s); return "" }',
  ],
  [
    'python',
    'def solve(s):\n    print(s)\n    if s: raise ValueError(s)\n    return ""',
  ],
] as const)(
  'keeps hidden %s runs free of console and exception text',
  async (language, source) => {
    expect(await run({ inputs: ['private', ''], language, source })).toEqual([
      { error: 'exception', output: null },
      { output: '' },
    ]);
  }
);

it('blocks TypeScript type errors before solve, even with code help off', async () => {
  const source =
    'function solve(input: string): string { console.log(input); return 0/0; }';
  const [row] = await run({
    debug: true,
    inputs: ['2 3'],
    language: 'typescript',
    source,
  });
  expect(row).toEqual({
    detail: expect.stringContaining(
      "Type 'number' is not assignable to type 'string'"
    ),
    error: 'compile',
    output: null,
  });
  const [hidden] = await run({
    inputs: ['private'],
    language: 'typescript',
    source,
  });
  expect(hidden).toMatchObject({ error: 'compile', output: null });
}, 30_000);

it('previews raw JavaScript values without turning them into graded strings', async () => {
  const source =
    'function solve(s) { return [NaN, undefined, null, -0, Infinity, 42, false, 42n, {a:[1,NaN,undefined]}, "NaN"][+s] }';
  const cases = [
    'NaN',
    'undefined',
    'null',
    '-0',
    'Infinity',
    '42',
    'false',
    '42n',
    '{"a":[1,NaN,undefined]}',
  ];
  const result = await run({
    debug: true,
    inputs: [...cases.map((_, i) => String(i)), '9'],
    language: 'javascript',
    source,
  });
  expect(result).toEqual([
    ...cases.map((detail) => ({ detail, error: 'invalid', output: null })),
    { output: 'NaN' },
  ]);
  expect(await run({ inputs: ['5'], language: 'javascript', source })).toEqual([
    { error: 'invalid', output: null },
  ]);
});

it('shows Python values using repr and preserves oversized strings on samples', async () => {
  const result = await run({
    debug: true,
    inputs: ['0', '1', '2', '3'],
    language: 'python',
    source: 'def solve(s): return [42, None, False, "x" * 2049][int(s)]',
  });
  expect(result.map((row) => row.output === null && row.detail)).toEqual([
    '42',
    'None',
    'False',
    JSON.stringify('x'.repeat(2049)),
  ]);
});

it('preserves embedded NULs in a quoted sample preview', async () => {
  const [row] = await run({
    debug: true,
    inputs: ['a'],
    language: 'javascript',
    source: 'function solve(s){return s+"\\0b"}',
  });
  expect(row).toEqual({
    detail: JSON.stringify('a\0b'),
    error: 'invalid',
    output: null,
  });
});

it('gives a JavaScript function room for a million numbers', async () => {
  const [row] = await run({
    inputs: ['1000000'],
    language: 'javascript',
    source: `function solve(n) {
      // Filled natively: the test is of room, not of speed on a busy machine.
      const list = new Array(Number(n)).fill(7);
      return String(list.length + list[n - 1]);
    }`,
  });
  expect(row).toEqual({ output: '1000007' });
});
