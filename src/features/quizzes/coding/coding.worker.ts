import { CODING_TEXT_MAX } from '@/features/questions/codingLimits';
import {
  CONSOLE_UNITS,
  jsConsole,
  pythonConsole,
  withConsole,
} from './console';
import { runNode } from './node';
import { checked, PREVIEW_LIMIT, printedRow } from './output';
import type { RunMessage, RunRequest, RunResult } from './run';

const send = (message: RunMessage) => self.postMessage(message);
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

async function javascript(source: string, debug: boolean, program: boolean) {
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
      // Room for a million numbers (Epo 2026-12-14). The limit refuses one
      // large allocation; the deadline is what ends runaway code.
      vm.runtime.setMemoryLimit(64 * 1024 * 1024);
      vm.runtime.setMaxStackSize(256 * 1024);
      const deadline = Date.now() + 500;
      vm.runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
      if (program) return runNode(vm, source, input, deadline, debug);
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
async function typescript(source: string, debug: boolean, program: boolean) {
  const { compile } = await import('./intelligence/javascript');
  const result = compile(source, program);
  if ('error' in result)
    return (): RunResult => ({
      detail: result.error,
      error: 'compile',
      output: null,
    });
  return javascript(result.code, debug, program);
}

// A whole program: its own stdout is the answer and stderr the console. The
// original stdout carries both, bounded, with the exit code; an error's last
// lines travel apart from what the program wrote.
function pythonProgram(source: string) {
  return [
    'import sys, io, json',
    'class Bounded(io.StringIO):',
    '    def __init__(self, limit):',
    '        super().__init__()',
    '        self.limit = limit',
    '    def write(self, s):',
    '        room = self.limit - self.tell()',
    '        if room > 0: super().write(s[:room])',
    '        return len(s)',
    'real = sys.stdout',
    'out = sys.stdout = Bounded(' + (2 * PREVIEW_LIMIT + 1) + ')',
    'err = sys.stderr = Bounded(' + CONSOLE_UNITS + ')',
    'failure = None',
    'try:',
    '    exec(compile(' +
      JSON.stringify(source) +
      ', "main.py", "exec"), {"__name__": "__main__"})',
    'except SystemExit as e:',
    '    if isinstance(e.code, int): failure = "exit code %d" % e.code if e.code else None',
    '    elif e.code is not None: failure = str(e.code)[:240]',
    'except BaseException:',
    '    import traceback',
    '    failure = traceback.format_exc(limit=-3)[-240:]',
    'real.write(json.dumps([out.getvalue(), err.getvalue(), failure]))',
  ].join('\n');
}

async function python(source: string, debug: boolean, program: boolean) {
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
    const script = program
      ? pythonProgram(source)
      : [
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
        if (stdout.length < 200_000)
          stdout += text.slice(0, 200_000 - stdout.length);
      },
    });
    // The test's input on file descriptor 0, for a function too (Epo
    // 2026-12-14): input(), sys.stdin and open(0) all read it. The library's
    // own stdin takes text and cuts it at a byte count, mid character.
    const bytes = new TextEncoder().encode(input);
    let read = 0;
    const imports = wasi.getImportObject();
    const files = imports.wasi_snapshot_preview1.fd_read;
    let memory: WebAssembly.Memory | undefined;
    imports.wasi_snapshot_preview1.fd_read = (fd, vectors, count, result) => {
      if (fd !== 0 || !memory) return files(fd, vectors, count, result);
      const view = new DataView(memory.buffer);
      let total = 0;
      for (let i = 0; i < count && read < bytes.length; i++) {
        const at = view.getUint32(vectors + 8 * i, true);
        const room = view.getUint32(vectors + 8 * i + 4, true);
        const chunk = bytes.subarray(read, read + room);
        new Uint8Array(memory.buffer, at, chunk.length).set(chunk);
        read += chunk.length;
        total += chunk.length;
      }
      view.setUint32(result, total, true);
      return 0;
    };
    const instance = await WebAssembly.instantiate(module, imports);
    if (instance.exports.memory instanceof WebAssembly.Memory)
      memory = instance.exports.memory;
    const { exitCode } = wasi.start({ instance, module });
    if (program) {
      const [out, err, failure]: [string, string, string | null] =
        JSON.parse(stdout);
      const row = printedRow(out, failure?.trim() ?? undefined);
      return debug ? withConsole(row, err) : row;
    }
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
    const solve = await runtimes[data.language](
      data.source,
      debug,
      data.program === true
    );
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
