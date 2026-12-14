import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { JavaBuild, JavaCase, JavaSource } from './java';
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
let compile: (source: string, program?: boolean) => Promise<JavaBuild>;
let execute: (data: JavaCase) => Promise<RunResult>;
beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    (url: string) => new Response(readFileSync(asset(url.split('/').at(-1)!)))
  );
  const build = channel<JavaSource, JavaBuild>();
  compile = (source, program = false) => build({ program, source });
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
  expect(
    await execute({ ...build, debug: true, input: '2 3', program: false })
  ).toEqual({
    console: '1\n',
    output: '5',
  });
  expect(
    await execute({ ...build, debug: true, input: '4 5', program: false })
  ).toEqual({
    console: '1\n',
    output: '9',
  });
  expect(
    await execute({ ...build, debug: false, input: '3 4', program: false })
  ).toEqual({
    output: '7',
  });
  expect(
    await execute({ ...build, debug: false, input: '', program: false })
  ).toEqual({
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
  expect(
    await execute({ ...build, debug: false, input: 'next', program: false })
  ).toEqual({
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
  expect(
    await execute({ ...build, debug: true, input: '3.5', program: false })
  ).toEqual({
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

it('runs a whole Java program on standard input and fails one that ends in an error', async () => {
  const build = await compile(
    `import java.util.Scanner;
public class Main {
  public static void main(String[] args) {
    Scanner in = new Scanner(System.in);
    int n = in.nextInt();
    long sum = 0;
    for (int i = 0; i < n; i++) sum += in.nextInt();
    System.err.println("read " + n);
    System.out.println("Σ " + sum);
  }
}`,
    true
  );
  if (!build || 'error' in build)
    throw new Error('Java build failed: ' + JSON.stringify(build));
  const run = { ...build, program: true };
  expect(
    await execute({ ...run, debug: true, input: '3\n10 20 33\n' })
  ).toEqual({ console: 'read 3\n', output: 'Σ 63\n' });
  expect(await execute({ ...run, debug: false, input: '1 5' })).toEqual({
    output: 'Σ 5\n',
  });
  // The input ends early: what was printed does not count.
  expect(await execute({ ...run, debug: true, input: '2 1' })).toEqual({
    detail: expect.stringContaining('NoSuchElementException'),
    error: 'exception',
    output: null,
  });
  expect(
    await compile('public class Main { static int unused; }', true)
  ).toMatchObject({ error: expect.stringContaining('Main.main(String[])') });
}, 30_000);

it('feeds a Java function its input on System.in as well', async () => {
  const build = await compile(`import java.util.Scanner;
public class Solution {
  public static String solve(String input) {
    return new Scanner(System.in).nextLine().toUpperCase();
  }
}`);
  if (!build || 'error' in build)
    throw new Error('Java build failed: ' + JSON.stringify(build));
  expect(
    await execute({ ...build, debug: false, input: 'héllo\n', program: false })
  ).toEqual({ output: 'HÉLLO' });
}, 30_000);
