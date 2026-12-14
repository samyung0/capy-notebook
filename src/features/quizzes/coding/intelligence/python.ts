import init, { State } from 'pyrefly-wasm';
import wasm from 'pyrefly-wasm/pyrefly_wasm_bg.wasm?url';
import type { Analysis } from './service';

const file = 'solution.py';
let state: State;
let source = '';
export const ready = init(wasm).then(() => {
  state = new State('3.12');
  state.updateSandboxFiles(
    { [file]: '', 'pyrefly.toml': 'python-version = "3.12"\n' },
    true
  );
  state.setActiveFile(file);
});

// Pyrefly uses one-based lines and Unicode code points. CodeMirror uses
// zero-based UTF-16 offsets, which differ after supplementary characters.
export function check(text: string, position?: number): Analysis {
  if (source !== text) {
    state.updateSingleFile(file, text);
    source = text;
  }
  if (position !== undefined) {
    const prefix = source.slice(0, position);
    const line = prefix.split('\n').length;
    const column =
      Array.from(prefix.slice(prefix.lastIndexOf('\n') + 1)).length + 1;
    const items = state.autoComplete(line, column);
    return {
      options: items.map(({ label, kind }) => ({ label, type: kinds[kind] })),
    };
  }
  const lines = source.split('\n');
  let offset = 0;
  const starts = lines.map((line) => {
    const start = offset;
    offset += line.length + 1;
    return start;
  });
  const at = (row: number, column: number) =>
    row > lines.length
      ? source.length
      : starts[row - 1] +
        Array.from(lines[row - 1])
          .slice(0, column - 1)
          .join('').length;
  return {
    diagnostics: state
      .getErrors()
      .filter((issue) => issue.filename === file && issue.severity >= 4)
      .slice(0, 100)
      .map((issue) => ({
        from: at(issue.startLineNumber, issue.startColumn),
        message: issue.message_header,
        severity: issue.severity === 8 ? 'error' : 'warning',
        to: at(issue.endLineNumber, issue.endColumn),
      })),
  };
}

const kinds: Record<number, string> = {
  0: 'method',
  1: 'function',
  3: 'property',
  4: 'variable',
  5: 'class',
  8: 'namespace',
  9: 'property',
  17: 'keyword',
};
