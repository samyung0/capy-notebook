import type { RunResult } from './run';

// One extra character tells the UI when the program wrote more.
const LIMIT = 4096;
export const CONSOLE_UNITS = 2 * LIMIT + 1;

export function withConsole(row: RunResult, text: unknown): RunResult {
  if (typeof text !== 'string' || !text) return row;
  const chars = Array.from(text.slice(0, 2 * LIMIT + 1));
  return chars.length > LIMIT
    ? { ...row, console: chars.slice(0, LIMIT).join(''), truncated: true }
    : { ...row, console: text };
}

// Keep values and formatting inside QuickJS. Read one bounded string after solve,
// so even a loop writing thousands of lines sends just one worker message.
export function jsConsole(debug: boolean) {
  const limit = debug ? CONSOLE_UNITS : 0;
  return `(() => {
    let text = '';
    function write(prefix) {
      return (...args) => {
        if (text.length >= ${limit}) return;
        text += prefix;
        for (let i = 0; i < args.length && text.length < ${limit}; i++) {
          if (i) text += ' ';
          const value = args[i];
          try {
            const s = typeof value === 'object' ? JSON.stringify(value) : String(value);
            text += s.slice(0, ${limit} - text.length);
          } catch {
            text += '[…]';
          }
        }
        text += '\\n';
      };
    }
    globalThis.console = { log: write(''), warn: write('[warn] '), error: write('[error] ') };
    return () => text;
  })()`;
}

// print() writes to a bounded stream. The original stdout carries only the
// answer and captured text, including when the student's function raises.
export function pythonConsole(debug: boolean) {
  const limit = debug ? LIMIT + 1 : 0;
  return `class Console:
    text = ""
    def write(self, s):
        room = ${limit} - len(self.text)
        if room > 0:
            self.text += s[:room]
        return len(s)
    def flush(self):
        pass
out = sys.stdout
logs = sys.stdout = Console()`;
}
