import { CONSOLE_UNITS, withConsole } from './console';
import type { JavaCase } from './java';
import { checked, PREVIEW_LIMIT, printedRow } from './output';
import type { RunResult } from './run';

const unsupported = () => {
  throw new Error('Unsupported Java API');
};
const noop = () => null;
const identity = (x: unknown) => x;
const STR = Symbol('String conversion');
const DONE = Symbol('End of main');

// Implement just the pinned TeaVM entry point's String[] conversion.
// Treat generated function bodies as identifiers. Never evaluate them,
// resolve globals, or look up arbitrary properties on the host.
function argumentsBridge(args: string[], wrap: (s: string) => unknown) {
  return {
    callFunction1: (token: unknown, v: unknown) => {
      if (token === STR && typeof v === 'string') return v;
      if (token === DONE) return null;
      return unsupported();
    },
    callMethod0: unsupported,
    createClass: () => Object.create(null),
    createFunction1: (_: unknown, body: unknown) => {
      if (body === 'return str;') return STR;
      if (body === "{if(typeof callback==='function'){callback();}}")
        return DONE;
      return unsupported();
    },
    defineFunction: identity,
    defineStaticMethod: noop,
    getProperty: (target: unknown, key: unknown) => {
      if (target === args && key === 'length') return 1;
      if (target === args && key === 0) return args[0];
      return unsupported();
    },
    global: unsupported,
    instanceOf: unsupported,
    instanceOfOrNull: unsupported,
    isPrimitive: (value: unknown, type: string) => typeof value === type,
    isUndefined: (value: unknown) => value === undefined,
    javaObjectToJS: unsupported,
    stringBuiltinsSupported: () => true,
    unwrapInt: identity,
    unwrapJavaObject: unsupported,
    wrapInt: identity,
    wrapObject: (s: unknown) =>
      typeof s === 'string' ? wrap(s) : unsupported(),
  };
}

async function execute({
  module,
  input,
  debug,
  program,
}: JavaCase): Promise<RunResult> {
  const args = [input];
  let log = '',
    result = '';
  // A program's own streams: stdout is its answer, stderr its console, and
  // after the driver's NUL comes the error that ended it.
  let printed = '',
    problem: string | undefined;
  const stdin = new TextEncoder().encode(input);
  let read = 0;
  const [section] = WebAssembly.Module.customSections(
    module,
    'teavm.memoryRequirements'
  );
  const { min, dataSize } = JSON.parse(new TextDecoder().decode(section)) as {
    min: number;
    dataSize: number;
  };
  // This bounds linear memory only. Java objects also use browser-managed Wasm GC.
  const maximum = 256;
  let instance: WebAssembly.Instance;
  const imports: WebAssembly.Imports = {
    env: { memory: new WebAssembly.Memory({ initial: min, maximum }) },
    teavm: { decorateException: noop, takeStackTrace: noop },
    teavmConsole: {
      putcharStderr: (ch: number) => {
        if (!program) {
          if (result.length < 2 * PREVIEW_LIMIT + 2)
            result += String.fromCharCode(ch);
        } else if (problem !== undefined) {
          if (problem.length < 240) problem += String.fromCharCode(ch);
        } else if (ch === 0) problem = '';
        else if (log.length < CONSOLE_UNITS) log += String.fromCharCode(ch);
      },
      putcharStdout: (ch: number) => {
        if (program) {
          if (printed.length < 2 * PREVIEW_LIMIT + 1)
            printed += String.fromCharCode(ch);
        } else if (debug && log.length < CONSOLE_UNITS)
          log += String.fromCharCode(ch);
      },
      // System.in holds the test's input, for a function too (Epo
      // 2026-12-14): one UTF-8 byte a call, -1 at its end.
      readStdin: () => (read < stdin.length ? stdin[read++] : -1),
    },
    teavmDate: { currentTimeMillis: Date.now },
    teavmJso: argumentsBridge(args, (value) => {
      const wrap = instance.exports['teavm.jso.createWrapper'];
      if (typeof wrap !== 'function') return unsupported();
      return wrap(value);
    }),
    // The numeric functions java.lang.Math and Random compile to.
    teavmMath: Object.fromEntries(
      Object.getOwnPropertyNames(Math)
        .map((name) => [name, Math[name as keyof Math]])
        .filter(([, value]) => typeof value === 'function')
    ),
    teavmMemory: {
      heapOffset: Math.ceil(dataSize / 256) * 256,
      maxSize: maximum * 65_536,
      notifyHeapResized: noop,
    },
  };
  // Missing imports fail at link time. Exclude inherited properties too.
  Object.setPrototypeOf(imports, null);
  for (const group of Object.values(imports))
    Object.setPrototypeOf(group, null);
  instance = await WebAssembly.instantiate(module, imports);
  const entry = instance.exports.main;
  if (!(entry instanceof WebAssembly.Global)) return unsupported();
  if (program) {
    let row: RunResult;
    try {
      entry.value(args);
      row = printedRow(printed);
    } catch (error) {
      row = printedRow(
        printed,
        problem ?? (error instanceof Error ? error.message : String(error))
      );
    }
    if (debug) return withConsole(row, log);
    return row.output === null ? { error: row.error, output: null } : row;
  }
  entry.value(args);
  let row: RunResult;
  if (result[0] === 'S') row = checked(result.slice(1));
  else if (result === 'N') row = checked(null, 'null');
  else
    row = {
      detail: result.slice(1, PREVIEW_LIMIT + 1),
      error: 'exception',
      output: null,
    };
  if (debug) return withConsole(row, log);
  return row.output === null ? { error: row.error, output: null } : row;
}

self.onmessage = async ({ data }: MessageEvent<JavaCase>) => {
  try {
    self.postMessage(await execute(data));
  } catch (error) {
    const row: RunResult = { error: 'exception', output: null };
    if (data.debug)
      row.detail = error instanceof Error ? error.message : String(error);
    self.postMessage(row);
  }
};
// Loaded: the case's time limit starts with the case, not the download.
self.postMessage('ready');
