import { CODING_TEXT_MAX } from '@/features/questions/codingLimits';
import { jsConsole, pythonConsole, withConsole } from './console';
import type { RunMessage, RunRequest, RunResult } from './run';

const send = (message: RunMessage) => self.postMessage(message);
// The display is for samples only. An invalid return must still submit
// null, even when its printed form matches the expected string.
const PREVIEW_LIMIT = 4096;
function checked(output: unknown, preview?: unknown): RunResult {
  if (
    typeof output === 'string' &&
    output.length <= 2 * CODING_TEXT_MAX &&
    Array.from(output).length <= CODING_TEXT_MAX &&
    !output.includes('\0')
  )
    return { output };
  const text =
    typeof output === 'string'
      ? JSON.stringify(output.slice(0, 2 * PREVIEW_LIMIT + 1))
      : preview;
  const chars =
    typeof text === 'string'
      ? Array.from(text.slice(0, 2 * PREVIEW_LIMIT + 1))
      : [];
  const detail =
    chars.length > PREVIEW_LIMIT
      ? chars.slice(0, PREVIEW_LIMIT).join('') + '…'
      : chars.join('');
  return { detail, error: 'invalid', output: null };
}

// Encode strings before crossing QuickJS's NUL-terminated string boundary.
// Format other values in the guest so inspection shares its memory and time limits.
const describeReturn = `(value) => {
  if (typeof value === "string") return JSON.stringify(value.slice(0, ${2 * PREVIEW_LIMIT + 1}));
  function inspect(v, depth) {
    if (typeof v === "string") return JSON.stringify(v);
    if (Object.is(v, -0)) return "-0";
    if (typeof v === "bigint") return String(v)+"n";
    if (v === null || typeof v !== "object") return String(v);
    if (depth === 0) return "…";
    if (Array.isArray(v)) return "[" + v.map(item => inspect(item, depth-1)).join(",") + "]";
    const tag = Object.prototype.toString.call(v);
    if (tag !== "[object Object]") return String(v);
    return "{" + Object.keys(v).map(key => JSON.stringify(key)+":"+inspect(v[key], depth-1)).join(",") + "}";
  }
  return inspect(value, 10).slice(0, ${2 * PREVIEW_LIMIT + 1});
}`;

async function javascript(source: string, debug: boolean) {
  const [
    { default: variant },
    { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline },
  ] = await Promise.all([
    import('@jitl/quickjs-singlefile-browser-release-sync'),
    import('quickjs-emscripten-core'),
  ]);
  const js = await newQuickJSWASMModuleFromVariant(variant);
  return (input: string): RunResult => {
    const vm = js.newContext();
    try {
      vm.runtime.setMemoryLimit(8 * 1024 * 1024);
      vm.runtime.setMaxStackSize(256 * 1024);
      vm.runtime.setInterruptHandler(
        shouldInterruptAfterDeadline(Date.now() + 500)
      );
      return vm.unwrapResult(vm.evalCode(jsConsole(debug))).consume((read) => {
        const result = vm.evalCode(
          '"use strict";\n' +
            source +
            '\n;solve(' +
            JSON.stringify(input) +
            ')',
          'solution.js'
        );
        let row: RunResult;
        if (result.error) {
          const detail = result.error
            .consume((error) => vm.getString(error))
            .slice(0, 240);
          row = {
            detail,
            error: detail.includes('interrupted') ? 'timeout' : 'exception',
            output: null,
          };
        } else {
          row = result.value.consume((value): RunResult => {
            const string = vm.typeof(value) === 'string';
            if (!string && !debug) return { error: 'invalid', output: null };
            const rendered = vm
              .unwrapResult(vm.evalCode(describeReturn))
              .consume((format) =>
                vm.callFunction(format, vm.undefined, value)
              );
            if (rendered.error) {
              rendered.error.dispose();
              return checked(null, vm.typeof(value));
            }
            return rendered.value.consume((handle) => {
              const text = vm.getString(handle);
              return string ? checked(JSON.parse(text)) : checked(null, text);
            });
          });
        }
        if (!debug) return row;
        const logs = vm.callFunction(read, vm.undefined);
        if (logs.error) {
          logs.error.dispose();
          return row;
        }
        return withConsole(
          row,
          logs.value.consume((text) => vm.getString(text))
        );
      });
    } finally {
      vm.dispose();
    }
  };
}

// Compile only the submitted file, once for all inputs. Run the emitted
// JavaScript inside QuickJS, never in the worker's own JS environment.
async function typescript(source: string, debug: boolean) {
  const { compile } = await import('./intelligence/javascript');
  const result = compile(source);
  if ('error' in result)
    return (): RunResult => ({
      detail: result.error,
      error: 'compile',
      output: null,
    });
  return javascript(result.code, debug);
}

async function python(source: string, debug: boolean) {
  const [{ WASI }, { default: url }] = await Promise.all([
    import('@runno/wasi'),
    import('@antonz/python-wasi/dist/python.wasm?url'),
  ]);
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error('Python unavailable');
  const bytes = url.endsWith('.bin')
    ? new Response(response.body.pipeThrough(new DecompressionStream('gzip')))
    : response;
  const module = await WebAssembly.compile(await bytes.arrayBuffer());
  return async (input: string): Promise<RunResult> => {
    let stdout = '',
      stderr = '';
    const script = [
      'import sys, json',
      pythonConsole(debug),
      'scope = {}',
      'answer = preview = None',
      'try:',
      '    exec(compile(' +
        JSON.stringify(source) +
        ', "solution.py", "exec"), scope)',
      '    result = scope["solve"](' + JSON.stringify(input) + ')',
      '    if isinstance(result,str): answer = result[:' +
        (debug ? PREVIEW_LIMIT + 1 : CODING_TEXT_MAX + 1) +
        ']',
      ...(debug
        ? ['    else: preview = repr(result)[:' + (PREVIEW_LIMIT + 1) + ']']
        : []),
      'finally:',
      '    out.write(json.dumps([answer,logs.text,preview]))',
    ].join('\n');
    const wasi = new WASI({
      args: ['python', '-c', script],
      stderr: (text) => {
        stderr = (stderr + text.slice(-240)).slice(-240);
      },
      stdout: (text) => {
        // Up to 12 ASCII bytes per escaped Unicode character.
        if (stdout.length < 100_000)
          stdout += text.slice(0, 100_000 - stdout.length);
      },
    });
    const instance = await WebAssembly.instantiate(
      module,
      wasi.getImportObject()
    );
    const { exitCode } = wasi.start({ instance, module });
    const [output, logs, preview]: [unknown, unknown, unknown] =
      JSON.parse(stdout);
    const row: RunResult =
      exitCode === 0
        ? checked(output, preview)
        : { detail: stderr.trim(), error: 'exception', output: null };
    return debug ? withConsole(row, logs) : row;
  };
}

self.onmessage = async ({ data }: MessageEvent<RunRequest>) => {
  try {
    const debug = data.debug === true;
    const runtimes = { javascript, python, typescript };
    const solve = await runtimes[data.language](data.source, debug);
    send({ type: 'ready' });
    for (const input of data.inputs) {
      try {
        const result = await solve(input);
        // Compiler diagnostics concern the source alone. Runtime diagnostics
        // and return previews must stay out of hidden results.
        const row =
          debug || result.output !== null || result.error === 'compile'
            ? result
            : { error: result.error, output: null };
        send({ row, type: 'result' });
      } catch {
        send({ row: { error: 'exception', output: null }, type: 'result' });
      }
    }
  } catch {
    send({ type: 'unavailable' });
  }
};
