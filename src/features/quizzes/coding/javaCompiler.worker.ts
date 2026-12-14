import sdkUrl from '@live-codes/java-wasm/dist/teavm/compile-classlib-teavm.bin?url';
import compilerUrl from '@live-codes/java-wasm/dist/teavm/compiler.wasm?url';
import loaderUrl from '@live-codes/java-wasm/dist/teavm/compiler.wasm-runtime.js?url';
import runtimeUrl from '@live-codes/java-wasm/dist/teavm/runtime-classlib-teavm.bin?url';
import type { JavaBuild, JavaSource } from './java';
import { compileJava } from './javaRepair';

type Diagnostic = {
  severity: string;
  fileName: string;
  lineNumber: number;
  message: string;
};
type Compiler = {
  setSdk(data: Int8Array): void;
  setTeaVMClasslib(data: Int8Array): void;
  onDiagnostic(report: (d: Diagnostic) => void): { destroy(): void };
  clearSourceFiles(): void;
  clearOutputFiles(): void;
  addSourceFile(name: string, text: string): void;
  compile(): boolean;
  generateWebAssembly(options: {
    outputName: string;
    mainClass: string;
    strictMode: boolean;
  }): boolean;
  getWebAssemblyOutputFile(file: string): Int8Array<ArrayBuffer>;
};

// Reserve the original stderr for the result. Student stdout and stderr
// both go to the bounded console. Null stays distinct from the string "null".
const driver = `public class Driver {
    public static void main(String[] args) {
        java.io.PrintStream result = System.err;
        System.setErr(System.out);
        try {
            String answer = Solution.solve(args[0]);
            result.print(answer == null ? "N" : "S" + answer);
        } catch (Throwable problem) {
            result.print("E" + problem);
        }
    }
}`;

// A whole program: the driver only reports what ended it. The case worker
// reads the text after the NUL as the error and the trap as a failed run.
const programDriver = `public class Driver {
    public static void main(String[] args) throws Throwable {
        try {
            Main.main(new String[0]);
        } catch (Throwable problem) {
            System.err.print("\\u0000" + problem);
            throw problem;
        }
    }
}`;

async function binary(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error('Missing Java runtime');
  return new Int8Array(await response.arrayBuffer());
}

// Only the pinned compiler uses TeaVM's general JS loader. Student modules
// are never instantiated here and receive no access to the loader.
async function init(): Promise<Compiler> {
  const [library, sdk, runtime] = await Promise.all([
    import(/* @vite-ignore */ loaderUrl).then(({ load }) => load(compilerUrl)),
    binary(sdkUrl),
    binary(runtimeUrl),
  ]);
  const compiler: Compiler = library.exports.createCompiler();
  compiler.setSdk(sdk);
  compiler.setTeaVMClasslib(runtime);
  return compiler;
}

let compiler: Compiler | undefined;
async function compile({ source, program }: JavaSource): Promise<JavaBuild> {
  compiler ??= await init();
  const c = compiler;
  let error = '';
  const listener = c.onDiagnostic((d) => {
    if (error || d.severity !== 'error') return;
    const location =
      d.fileName === 'Driver.java'
        ? program
          ? 'Main.main(String[])'
          : 'Solution.solve(String)'
        : d.fileName + ':' + d.lineNumber;
    error = (location + ' ' + d.message).slice(0, 500);
  });
  try {
    c.addSourceFile(program ? 'Main.java' : 'Solution.java', source);
    c.addSourceFile('Driver.java', program ? programDriver : driver);
    if (
      !c.compile() ||
      !(await c.generateWebAssembly({
        mainClass: 'Driver',
        outputName: 'answer',
        strictMode: true,
      }))
    ) {
      if (!error) throw new Error('Java compilation failed');
      return { error };
    }
    const bytes = c.getWebAssemblyOutputFile('answer.wasm');
    const module = await compileJava(
      new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length)
    );
    // An engine without JS string builtins leaves them as imports no case
    // worker supplies: the runner is unavailable, not the program wrong.
    if (
      WebAssembly.Module.imports(module).some(
        (item) => item.module === 'wasm:js-string'
      )
    )
      throw new Error('Java needs JS string builtins');
    return { module };
  } finally {
    listener.destroy();
    c.clearSourceFiles();
    c.clearOutputFiles();
  }
}
self.onmessage = async ({ data }: MessageEvent<JavaSource>) => {
  try {
    self.postMessage(await compile(data));
  } catch {
    self.postMessage(null);
  }
};
