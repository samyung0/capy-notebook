import type { RunResult } from './run';

export type JavaBuild = { module: WebAssembly.Module } | { error: string };
/** `program`: class Main with `main`, not `Solution.solve`. */
export type JavaSource = { source: string; program: boolean };
export type JavaCase = {
  module: WebAssembly.Module;
  input: string;
  debug: boolean;
  program: boolean;
};

// Keep one idle compiler across edits. A simultaneous run gets its own worker.
let idle: Worker | undefined;
let release: number | undefined;

const unavailable = () => new Error('Java runner unavailable');

// One answer from a worker, within `limit` ms; `message` asks for it.
function reply<T>(
  worker: Worker,
  limit: number,
  late: () => Error,
  signal?: AbortSignal,
  message?: JavaSource | JavaCase
): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = (error: Error) => {
      close();
      reject(error);
    };
    const abort = () => stop(new DOMException('Aborted', 'AbortError'));
    const fail = () => stop(unavailable());
    const timer = window.setTimeout(() => stop(late()), limit);
    function close() {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      worker.onmessage = null;
      worker.onmessageerror = null;
      worker.onerror = null;
    }
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    worker.onerror = fail;
    worker.onmessageerror = fail;
    worker.onmessage = ({ data }: MessageEvent<T | null>) => {
      if (!data) return fail();
      close();
      resolve(data);
    };
    try {
      if (message !== undefined) worker.postMessage(message);
    } catch {
      fail();
    }
  });
}

function keepWarm(compiler: Worker) {
  idle?.terminate();
  window.clearTimeout(release);
  idle = compiler;
  release = window.setTimeout(() => {
    compiler.terminate();
    idle = undefined;
  }, 60_000);
}

async function build(source: JavaSource, signal?: AbortSignal) {
  window.clearTimeout(release);
  const compiler =
    idle ??
    new Worker(new URL('./javaCompiler.worker.ts', import.meta.url), {
      type: 'module',
    });
  idle = undefined;
  try {
    const result = await reply<JavaBuild>(
      compiler,
      60_000,
      unavailable,
      signal,
      source
    );
    keepWarm(compiler);
    return result;
  } catch (error) {
    compiler.terminate();
    throw error;
  }
}

export async function runJava(
  source: string,
  inputs: string[],
  signal: AbortSignal | undefined,
  debug: boolean,
  program: boolean
): Promise<RunResult[]> {
  const result = await build({ program, source }, signal);
  if ('error' in result)
    return inputs.map(() => ({
      detail: result.error,
      error: 'compile',
      output: null,
    }));
  const rows: RunResult[] = [];
  for (const input of inputs) {
    const worker = new Worker(
      new URL('./javaCase.worker.ts', import.meta.url),
      { type: 'module' }
    );
    try {
      // Two seconds for the case itself, as the other runner gives: a slow
      // first download of the worker is no failed test.
      await reply<'ready'>(worker, 60_000, unavailable, signal);
      rows.push(
        await reply<RunResult>(
          worker,
          2000,
          () => new DOMException('Timed out', 'TimeoutError'),
          signal,
          { debug, input, module: result.module, program }
        )
      );
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'TimeoutError'))
        throw error;
      rows.push({ error: 'timeout', output: null });
    } finally {
      worker.terminate();
    }
  }
  return rows;
}
