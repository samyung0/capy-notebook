import ts from 'typescript-browser';
import type { Analysis } from './service';

// QuickJS has the ECMAScript library and our debug console, no browser DOM.
// Only these bundled files are visible to the language service.
const libraries = import.meta.glob<string>(
  '/node_modules/typescript-browser/lib/lib.es{5,20*}.d.ts',
  {
    eager: true,
    import: 'default',
    query: '?raw',
  }
);
if (!Object.keys(libraries).length)
  throw new Error('Missing ECMAScript declarations');
const library = '/lib.d.ts';
let file = '/solution.js';
const declarations =
  Object.values(libraries).join('\n') +
  '\ndeclare const console: Record<"log" | "warn" | "error", (...values: unknown[]) => void>;';
const snapshot = ts.ScriptSnapshot.fromString(declarations);
let source = '';
let version = 0;
const service = ts.createLanguageService({
  fileExists: (path) => path === library || path === file,
  getCompilationSettings: () => ({
    allowJs: true,
    checkJs: true,
    noEmit: true,
    noLib: true,
    noResolve: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2023,
    types: [],
  }),
  getCurrentDirectory: () => '/',
  getDefaultLibFileName: () => library,
  getScriptFileNames: () => [library, file],
  getScriptSnapshot: (path) =>
    path === library
      ? snapshot
      : path === file
        ? ts.ScriptSnapshot.fromString(source)
        : undefined,
  getScriptVersion: (path) => (path === file ? String(version) : '0'),
  readFile: (path) =>
    path === library ? declarations : path === file ? source : undefined,
});

export function check(
  language: 'javascript' | 'typescript',
  text: string,
  position?: number
): Analysis {
  const path = language === 'typescript' ? '/solution.ts' : '/solution.js';
  if (source !== text || file !== path) {
    file = path;
    source = text;
    version++;
  }
  if (position !== undefined) {
    const items = service.getCompletionsAtPosition(file, position, {});
    return {
      options: items?.entries.map(({ name, kind }) => ({
        label: name,
        type: kind,
      })),
    };
  }
  const syntax = service.getSyntacticDiagnostics(file);
  const issues = syntax.length ? syntax : service.getSemanticDiagnostics(file);
  return {
    diagnostics: issues.slice(0, 100).map((issue) => {
      const from = issue.start ?? 0;
      return {
        from,
        message: ts.flattenDiagnosticMessageText(issue.messageText, '\n'),
        severity:
          issue.category === ts.DiagnosticCategory.Error ? 'error' : 'warning',
        to: Math.min(source.length, from + (issue.length ?? 0)),
      };
    }),
  };
}
