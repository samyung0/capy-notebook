// The browser package ships JS bindings without declarations.
declare module 'pyrefly-wasm' {
  export default function init(url: string): Promise<void>;
  export class State {
    constructor(version: string);
    updateSandboxFiles(
      files: Record<string, string>,
      forceUpdate: boolean
    ): string | null;
    setActiveFile(file: string): void;
    updateSingleFile(file: string, source: string): void;
    autoComplete(
      line: number,
      column: number
    ): { label: string; kind: number }[];
    getErrors(): {
      filename: string;
      startLineNumber: number;
      startColumn: number;
      endLineNumber: number;
      endColumn: number;
      severity: number;
      message_header: string;
    }[];
  }
}
