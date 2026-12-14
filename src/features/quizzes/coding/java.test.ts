import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { JavaBuild, JavaCase } from './java';
import type { RunResult } from './run';

// Load the real compiler and guest bindings. Only replace the two worker
// transports and Vite's browser asset URLs for this Node test.
const asset = (name: string) =>
  createRequire(import.meta.url).resolve(
    '@live-codes/java-wasm/dist/teavm/' + name
  );
vi.mock(
  '@live-codes/java-wasm/dist/teavm/compiler.wasm-runtime.js?url',
  () => ({ default: asset('compiler.wasm-runtime.js') })
);
vi.mock('@live-codes/java-wasm/dist/teavm/compiler.wasm?url', () => ({
  default: asset('compiler.wasm'),
}));

function channel<Input, Output>() {
  let response: Output;
  const port = {
    onmessage: undefined as
      | undefined
      | ((event: { data: Input }) => Promise<void>),
    postMessage(value: Output) {
      response = value;
    },
  };
  vi.stubGlobal('self', port);
  return async (data: Input) => {
    vi.stubGlobal('self', port);
    await port.onmessage?.({ data });
    return response;
  };
}
let compile: (source: string) => Promise<JavaBuild>;
let execute: (data: JavaCase) => Promise<RunResult>;
beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    (url: string) => new Response(readFileSync(asset(url.split('/').at(-1)!)))
  );
  compile = channel<string, JavaBuild>();
  await import('./javaCompiler.worker');
  execute = channel<JavaCase, RunResult>();
  await import('./javaCase.worker');
});
afterAll(() => vi.unstubAllGlobals());

it('checks Java types and isolates sample results and hidden console output', async () => {
  const source = `import java.util.Scanner;
public class Solution {
  static int calls;
  public static String solve(String input) {
    Scanner reader = new Scanner(input);
    System.out.println(++calls);
    return Integer.toString(reader.nextInt() + reader.nextInt());
  }
}`;
  expect(
    await compile(source.replace('return Integer.toString', 'return '))
  ).toMatchObject({ error: expect.stringContaining('Solution.java:7') });
  const build = await compile(source);
  if (!build || 'error' in build)
    throw new Error('Java build failed: ' + JSON.stringify(build));
  expect(await execute({ ...build, debug: true, input: '2 3' })).toEqual({
    console: '1\n',
    output: '5',
  });
  expect(await execute({ ...build, debug: true, input: '4 5' })).toEqual({
    console: '1\n',
    output: '9',
  });
  expect(await execute({ ...build, debug: false, input: '3 4' })).toEqual({
    output: '7',
  });
  expect(await execute({ ...build, debug: false, input: '' })).toEqual({
    error: 'exception',
    output: null,
  });
}, 30_000);

it('runs a Java program whose loop never exits on the inputs that skip the loop', async () => {
  const build = await compile(`public class Solution {
  public static String solve(String input) {
    if (input.isEmpty()) { while (true) { System.out.println(input); } }
    return input;
  }
}`);
  if (!build || 'error' in build)
    throw new Error('Java build failed: ' + JSON.stringify(build));
  expect(await execute({ ...build, debug: false, input: 'next' })).toEqual({
    output: 'next',
  });
}, 30_000);

it('links the Math functions a Java program compiles to', async () => {
  const build = await compile(`public class Solution {
  public static String solve(String input) {
    double root = Math.sqrt(Math.pow(Double.parseDouble(input), 2));
    return Math.random() < 1 ? String.valueOf(Math.floor(root)) : "";
  }
}`);
  if (!build || 'error' in build)
    throw new Error('Java build failed: ' + JSON.stringify(build));
  expect(await execute({ ...build, debug: true, input: '3.5' })).toEqual({
    output: '3.0',
  });
}, 30_000);

it('reports no Java runner where the engine lacks JS string builtins', async () => {
  vi.spyOn(WebAssembly.Module, 'imports').mockReturnValueOnce([
    { kind: 'function', module: 'wasm:js-string', name: 'length' },
  ]);
  expect(
    await compile(
      'public class Solution { public static String solve(String s) { return s; } }'
    )
  ).toBeNull();
}, 30_000);
