import type { RunResult } from './run';

export type JavaBuild = { module: WebAssembly.Module } | { error: string };
export type JavaCase = {
  module: WebAssembly.Module;
  input: string;
  debug: boolean;
};

// Keep one idle compiler across edits. A simultaneous run gets its own worker.
let idle: Worker | undefined;
let release: number | undefined;

function request<T>(
  worker: Worker,
  message: string | JavaCase,
  signal?: AbortSignal
): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      close();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const fail = () => {
      close();
      reject(new Error('Java runner unavailable'));
    };
    const timer = window.setTimeout(
      typeof message === 'string'
        ? fail
        : () => {
            close();
            reject(new DOMException('Timed out', 'TimeoutError'));
          },
      typeof message === 'string' ? 60_000 : 2000
    );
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
      worker.postMessage(message);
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

async function build(source: string, signal?: AbortSignal) {
  window.clearTimeout(release);
  const compiler =
    idle ??
    new Worker(new URL('./javaCompiler.worker.ts', import.meta.url), {
      type: 'module',
    });
  idle = undefined;
  try {
    const result = await request<JavaBuild>(compiler, source, signal);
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
  debug: boolean
): Promise<RunResult[]> {
  const result = await build(source, signal);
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
      rows.push(
        await request<RunResult>(
          worker,
          { debug, input, module: result.module },
          signal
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
