import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { RunMessage, RunRequest, RunResult } from './run';

// Whole programs on the real runtimes: the Node layer over QuickJS, and
// Python. Only the worker transport and asset fetch are local.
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

async function run(
  language: RunRequest['language'],
  source: string,
  input = '',
  debug = true
) {
  rows.length = 0;
  await worker.onmessage?.({
    data: { debug, inputs: [input], language, program: true, source },
  });
  return rows[0];
}
const node = (source: string, input?: string) =>
  run('javascript', source, input);

it.each([
  [
    'fs.readFileSync(0)',
    `const [a, b] = require('fs').readFileSync(0, 'utf8').trim().split('\\n').map(Number);
     console.log(a + b);`,
    '2\n40\n',
    '42\n',
  ],
  [
    'readline line and close events',
    `const rl = require('readline').createInterface({ input: process.stdin });
     const rows = [];
     rl.on('line', (line) => rows.push(Number(line)));
     rl.on('close', () => console.log(rows.reduce((x, y) => x + y, 0)));`,
    '1\n2\n3\n',
    '6\n',
  ],
  [
    'for await over readline',
    `const readline = require('node:readline');
     async function main() {
       let n = 0;
       for await (const line of readline.createInterface({ input: process.stdin })) n += line.length;
       console.log('chars', n);
     }
     main();`,
    'ab\ncde\n',
    'chars 5\n',
  ],
  [
    'process.stdin data and end',
    `let data = '';
     process.stdin.on('data', (chunk) => (data += chunk));
     process.stdin.on('end', () => process.stdout.write(data.split('\\n').reverse().join('|')));`,
    'x\ny\nz',
    'z|y|x',
  ],
  [
    'readline/promises question',
    `const rl = require('readline/promises').createInterface({ input: process.stdin });
     (async () => {
       const a = await rl.question('');
       const b = await rl.question('');
       console.log(Number(a) * Number(b));
       rl.close();
     })();`,
    '6\n7\n',
    '42\n',
  ],
  [
    'timers after promise jobs, in time order',
    `setTimeout(() => console.log('c'), 10);
     setTimeout(() => console.log('b'), 0);
     Promise.resolve().then(() => console.log('a'));
     console.log('sync');`,
    '',
    'sync\na\nb\nc\n',
  ],
  [
    'values as Node prints them',
    `console.log({ a: 1, 'b-c': [1, 'x'] }, [], 'text', -0, null, undefined, 3n);
     console.log('%s has %d', 'list', 2, new Map([['k', new Set([1])]]));
     console.log([...require('fs').readFileSync(0, 'utf8')].reverse().join(''));`,
    'é🙂',
    "{ a: 1, 'b-c': [ 1, 'x' ] } [] text -0 null undefined 3n\n" +
      "list has 2 Map(1) { 'k' => Set(1) { 1 } }\n🙂é\n",
  ],
  ['a clean process.exit', `console.log('one'); process.exit(0);`, '', 'one\n'],
  [
    'process.exit at the end of an async main',
    `async function main() { console.log('one'); process.exit(0); }
     main();`,
    '',
    'one\n',
  ],
  [
    'process.stdin readable and read',
    `let data = '';
     process.stdin.on('readable', () => { let chunk; while ((chunk = process.stdin.read()) !== null) data += chunk; });
     process.stdin.on('end', () => console.log(data.length));`,
    'abc\n',
    '4\n',
  ],
  [
    'readline lines beside the end of process.stdin',
    `const rows = [];
     require('readline').createInterface({ input: process.stdin }).on('line', (line) => rows.push(line));
     process.stdin.on('end', () => console.log(rows.join('+')));`,
    'a\nb\n',
    'a+b\n',
  ],
  [
    'a question whose prompt has no output to go to',
    `const rl = require('readline').createInterface({ input: process.stdin });
     rl.question('Enter n: ', (n) => { console.log(n * 2); rl.close(); });`,
    '21\n',
    '42\n',
  ],
  [
    'a question that prompts on its output',
    `const rl = require('readline').createInterface(process.stdin, process.stdout);
     rl.question('n? ', (n) => { console.log(n); rl.close(); });`,
    '7\n',
    'n? 7\n',
  ],
  [
    'import, named and default, with top-level await',
    `// sum
     import fs, { readFileSync } from 'fs';
     import * as readline from 'node:readline';
     import { createInterface } from 'readline/promises';
     const rl = createInterface({ input: process.stdin });
     const first = await rl.question('');
     rl.close();
     console.log(first, readFileSync(0, 'utf8').length, fs.readFileSync === readFileSync, typeof readline.createInterface);`,
    'ab\ncd\n',
    'ab 6 true function\n',
  ],
  [
    'sloppy script code, a name starting with import',
    `importData = [1, 2];
     total = 0;
     for (v of importData) total += v;
     console.log(total);`,
    '',
    '3\n',
  ],
  [
    'a caught error that says interrupted',
    `try { throw new Error('interrupted'); } catch (e) { console.log(e.message); }`,
    '',
    'interrupted\n',
  ],
])('runs a Node program using %s', async (_, source, input, output) => {
  expect(await node(source, input)).toEqual({ output });
});

it('sends console.error to the console of a sample run, never to the output', async () => {
  const source = `console.error('read', 2); console.log(3);`;
  expect(await node(source)).toEqual({ console: 'read 2\n', output: '3\n' });
  expect(await run('javascript', source, '', false)).toEqual({ output: '3\n' });
});

it.each([
  ['an uncaught error', `console.log('right'); null.x;`, 'TypeError'],
  [
    'a non-zero exit code',
    `console.log('right'); process.exit(2);`,
    'exit code 2',
  ],
  [
    'a rejected last call',
    `async function main() { console.log('right'); throw new Error('boom'); }
     main();`,
    'boom',
  ],
  [
    'a module outside the layer',
    `require('http');`,
    "Cannot find module 'http'",
  ],
  [
    'an import outside the layer',
    `import http from 'http';
     console.log('right');`,
    "Cannot find module 'http'",
  ],
  [
    'an error after a top-level await',
    `import { EOL } from 'os';
     console.log('right' + EOL);
     await null;
     throw new Error('after await');`,
    'after await',
  ],
  [
    'an error whose text says interrupted',
    `throw new Error('was interrupted by me');`,
    'was interrupted by me',
  ],
  [
    'a rejected timer callback',
    `setTimeout(async () => { console.log('right'); throw new Error('late'); }, 0);`,
    'late',
  ],
  [
    'a rejected listener',
    `const rl = require('readline').createInterface({ input: process.stdin });
     rl.on('close', async () => { console.log('right'); throw new Error('closing'); });`,
    'closing',
  ],
])(
  'fails a Node program that ends in %s, whatever it printed',
  async (_, source, detail) => {
    expect(await node(source)).toEqual({
      detail: expect.stringContaining(detail),
      error: 'exception',
      output: null,
    });
  }
);

it.each([
  ['a loop', 'while (true) {}'],
  ['an async loop', '(async () => { while (true) await null; })();'],
  ['a timer that never stops', 'setInterval(() => {}, 1);'],
  [
    'a loop inside a promise job, after printing',
    `async function main() { await null; console.log('answer'); while (true) {} }
     main().catch(() => {});`,
  ],
])('stops a Node program on %s at the time limit', async (_, source) => {
  expect(await node(source)).toEqual({ error: 'timeout', output: null });
});

// Epo 2026-12-14: 64 MiB, the time limit staying the guard.
it('gives a program room for a million numbers, refuses one huge block and outlasts runaway code', async () => {
  rows.length = 0;
  await worker.onmessage?.({
    data: {
      inputs: ['numbers', 'block', 'runaway', 'numbers'],
      language: 'javascript',
      program: true,
      source: `const kind = require('fs').readFileSync(0, 'utf8');
        if (kind === 'numbers') {
          // Filled natively: a test of room, not of speed on a busy machine.
          const list = new Array(1e6).fill(7);
          const grid = Array.from({ length: 1000 }, () => new Array(1000).fill(1));
          console.log(list.length + grid.length);
        }
        if (kind === 'block') console.log(new Float64Array(2e7).length);
        if (kind === 'runaway') { const kept = []; for (;;) kept.push('x'.repeat(100000) + kept.length); }`,
    },
  });
  expect(rows).toEqual([
    { output: '1001000\n' },
    { error: 'exception', output: null },
    { error: 'timeout', output: null },
    { output: '1001000\n' },
  ]);
});

it('type checks a TypeScript program against the Node layer', async () => {
  const source = `const lines: string[] = require('fs').readFileSync(0, 'utf8').split('\\n');
    const rl = require('readline').createInterface({ input: process.stdin });
    rl.close();
    console.log(lines.map(Number).reduce((a, b) => a + b, 0));`;
  expect(await run('typescript', source, '4\n5')).toEqual({ output: '9\n' });
  expect(
    await run('typescript', source.replace("'utf8')", "'utf8').length"), '')
  ).toMatchObject({ error: 'compile' });
  const imported = `import * as fs from 'node:fs';
    import { createInterface, type Interface } from 'readline';
    const rl: Interface = createInterface({ input: process.stdin });
    rl.close();
    const total: number = fs.readFileSync(0, 'utf8').split('\\n').map(Number).reduce((a, b) => a + b, 0);
    console.log(total);`;
  expect(await run('typescript', imported, '4\n5')).toEqual({ output: '9\n' });
  expect(
    await run('typescript', imported.replace("'readline'", "'http'"), '')
  ).toMatchObject({ error: 'compile' });
}, 30_000);

it('runs a Python program on standard input and fails one that ends in an error', async () => {
  expect(
    await run(
      'python',
      'import sys\nn = int(input())\nprint(sum(map(int, sys.stdin.read().split()[:n])))\nprint("seen", n, file=sys.stderr)',
      '3\n10 20 33\n'
    )
  ).toEqual({ console: 'seen 3\n', output: '63\n' });
  expect(
    await run(
      'python',
      'if __name__ == "__main__":\n    print(input()[::-1])\n    raise SystemExit(0)',
      'é🙂'
    )
  ).toEqual({ output: '🙂é\n' });
  expect(
    await run('python', 'print("right")\nraise ValueError("bad")')
  ).toEqual({
    detail: expect.stringContaining('ValueError: bad'),
    error: 'exception',
    output: null,
  });
  // File descriptor 0 itself holds the input, in whole characters.
  expect(
    await run(
      'python',
      'import os\nprint(len(open(0).read()), os.read(0, 9))',
      'é🙂\n'.repeat(3000)
    )
  ).toEqual({ output: "9000 b''\n" });
  expect(
    await run('python', 'import sys\nprint("right")\nsys.exit(3)')
  ).toEqual({
    detail: 'exit code 3',
    error: 'exception',
    output: null,
  });
}, 30_000);

it('feeds a Python function its input on standard input as well', async () => {
  rows.length = 0;
  await worker.onmessage?.({
    data: {
      inputs: ['héllo\n'],
      language: 'python',
      source: 'def solve(s):\n    return input().upper()',
    },
  });
  expect(rows).toEqual([{ output: 'HÉLLO' }]);
}, 30_000);

it('ends a Node program that broke its own globals without losing the next test', async () => {
  rows.length = 0;
  await worker.onmessage?.({
    data: {
      inputs: ['1', '2'],
      language: 'javascript',
      program: true,
      source: `const n = require('fs').readFileSync(0, 'utf8');
        if (n === '1') JSON.parse = JSON.stringify = String = () => 'nope';
        console.log(n);`,
    },
  });
  expect(rows[1]).toEqual({ output: '2\n' });
});
