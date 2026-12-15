import { load } from './compiler.wasm-runtime.js';

async function binary(path) {
  const response = await fetch(path);
  return new Int8Array(await response.arrayBuffer());
}

async function init() {
  const [module, sdk, runtime] = await Promise.all([
    load('compiler.wasm'),
    binary('compile-classlib-teavm.bin'),
    binary('runtime-classlib-teavm.bin'),
  ]);
  const compiler = module.exports.createCompiler();
  compiler.setSdk(sdk);
  compiler.setTeaVMClasslib(runtime);
  return compiler;
}

let compiler;
async function compile({ source, driver }) {
  compiler ??= await init();
  compiler.clearSourceFiles();
  compiler.clearOutputFiles();
  const diagnostics = [];
  const listener = compiler.onDiagnostic((d) =>
    diagnostics.push(
      [d.type, d.severity, d.fileName, d.lineNumber, d.message].join(' ').trim()
    )
  );
  try {
    compiler.addSourceFile('Solution.java', source);
    compiler.addSourceFile('Driver.java', driver);
    const start = performance.now();
    if (!compiler.compile()) return { diagnostics };
    const javac = performance.now() - start;
    if (
      !(await compiler.generateWebAssembly({
        outputName: 'answer',
        mainClass: 'Driver',
        strictMode: true,
      }))
    )
      return { diagnostics };
    const bytes = compiler.getWebAssemblyOutputFile('answer.wasm');
    return { bytes, javac, tea: performance.now() - start - javac };
  } finally {
    listener.destroy();
  }
}

async function execute({ bytes, input }) {
  let log = '',
    result = '';
  const program = await load(bytes, {
    noAutoImports: true,
    installImports({ teavmConsole }) {
      teavmConsole.putcharStdout = (ch) => {
        if (log.length < 8192) log += String.fromCharCode(ch);
      };
      teavmConsole.putcharStderr = (ch) => {
        if (result.length < 8194) result += String.fromCharCode(ch);
      };
    },
  });
  await program.exports.main([input]);
  return { result, log };
}

self.onmessage = async ({ data }) => {
  try {
    self.postMessage(await (data.source ? compile(data) : execute(data)));
  } catch (error) {
    self.postMessage({ failure: String(error) });
  }
};
