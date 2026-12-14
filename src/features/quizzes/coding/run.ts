import type { CodingPrompt } from '@/features/questions/types';

export type RunRequest = {
  language: Exclude<CodingPrompt['language'], 'java'>;
  /** A whole program on standard input, not `solve(input)`. */
  program?: boolean;
  source: string;
  inputs: string[];
  debug?: boolean;
};
export type RunResult = { console?: string; truncated?: boolean } & (
  | { output: string }
  | {
      output: null;
      error: 'timeout' | 'invalid' | 'exception' | 'compile';
      detail?: string;
    }
);
export type RunMessage =
  | { type: 'ready' }
  | { type: 'result'; row: RunResult }
  | { type: 'unavailable' };

// Keep a hung interpreter off the UI thread. A broken or missing runtime
// must not turn a student's submission into a zero.
export function runCode(
  prompt: Pick<CodingPrompt, 'language' | 'program'>,
  source: string,
  inputs: string[],
  signal?: AbortSignal,
  debug = false
): Promise<RunResult[]> {
  const { language, program } = prompt;
  if (language === 'java')
    return import('./java').then(({ runJava }) =>
      runJava(source, inputs, signal, debug, program === true)
    );
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./coding.worker.ts', import.meta.url), {
      type: 'module',
    });
    const rows: RunResult[] = [];
    let timer: ReturnType<typeof setTimeout>;
    const close = () => {
      clearTimeout(timer);
      worker.terminate();
      signal?.removeEventListener('abort', abort);
    };
    const fail = () => {
      close();
      reject(new Error('Code runner unavailable'));
    };
    const abort = () => {
      close();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(fail, 60_000);
    worker.onerror = fail;
    worker.onmessage = ({ data }: MessageEvent<RunMessage>) => {
      clearTimeout(timer);
      if (data.type === 'unavailable') return fail();
      if (data.type === 'result') rows.push(data.row);
      if (rows.length === inputs.length) {
        close();
        resolve(rows);
        return;
      }
      timer = setTimeout(() => {
        close();
        rows.push({ error: 'timeout', output: null });
        // A hung guest stops its worker. Give later tests their own run.
        if (rows.length === inputs.length) resolve(rows);
        else
          runCode(
            prompt,
            source,
            inputs.slice(rows.length),
            signal,
            debug
          ).then((rest) => resolve([...rows, ...rest]), reject);
      }, 2000);
    };
    worker.postMessage({
      debug,
      inputs,
      language,
      program,
      source,
    } satisfies RunRequest);
  });
}
