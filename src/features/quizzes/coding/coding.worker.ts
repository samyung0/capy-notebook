import { CODING_TEXT_MAX } from '@/features/questions/codingLimits';
import { jsConsole, pythonConsole, withConsole } from './console';
import type { RunMessage, RunRequest, RunResult } from './run';

const send = (message: RunMessage) => self.postMessage(message);
const checked = (output: unknown): RunResult =>
  typeof output === 'string' &&
  output.length <= 2 * CODING_TEXT_MAX &&
  Array.from(output).length <= CODING_TEXT_MAX &&
  !output.includes('\0')
    ? { output }
    : { error: 'invalid', output: null };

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
        } else
          row = result.value.consume((value) =>
            checked(vm.typeof(value) === 'string' ? vm.getString(value) : null)
          );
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
  const { default: ts } = await import('typescript-browser');
  const result = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2023,
    },
    fileName: 'solution.ts',
    reportDiagnostics: true,
  });
  const error = result.diagnostics?.find(
    (d) => d.category === ts.DiagnosticCategory.Error
  );
  if (error) {
    const pos = error.file?.getLineAndCharacterOfPosition(error.start ?? 0);
    const message = ts.flattenDiagnosticMessageText(error.messageText, '\n');
    const detail = (
      pos
        ? 'solution.ts:' +
          (pos.line + 1) +
          ':' +
          (pos.character + 1) +
          ' ' +
          message
        : message
    ).slice(0, 240);
    return (): RunResult => ({ detail, error: 'exception', output: null });
  }
  return javascript(result.outputText, debug);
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
      'answer = None',
      'try:',
      '    exec(compile(' +
        JSON.stringify(source) +
        ', "solution.py", "exec"), scope)',
      '    result = scope["solve"](' + JSON.stringify(input) + ')',
      '    if isinstance(result,str) and len(result)<=' +
        CODING_TEXT_MAX +
        ': answer = result',
      'finally:',
      '    out.write(json.dumps([answer,logs.text]))',
    ].join('\n');
    const wasi = new WASI({
      args: ['python', '-c', script],
      stderr: (text) => {
        stderr = (stderr + text.slice(-240)).slice(-240);
      },
      stdout: (text) => {
        // Up to 12 ASCII bytes per escaped Unicode character.
        if (stdout.length < 80_000)
          stdout += text.slice(0, 80_000 - stdout.length);
      },
    });
    const instance = await WebAssembly.instantiate(
      module,
      wasi.getImportObject()
    );
    const { exitCode } = wasi.start({ instance, module });
    const [output, logs]: [unknown, unknown] = JSON.parse(stdout);
    const row: RunResult =
      exitCode === 0
        ? checked(output)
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
        // Hidden runs only need the submitted value, never diagnostic text.
        const row =
          debug || result.output !== null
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
