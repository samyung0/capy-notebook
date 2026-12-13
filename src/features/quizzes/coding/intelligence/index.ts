import {
  acceptCompletion,
  autocompletion,
  type CompletionContext,
} from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import { linter } from '@codemirror/lint';
import { Prec } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import type { CodingPrompt } from '@/features/questions/types';
import type { Analysis, Query } from './service';

const wordBefore = /[\p{ID_Continue}$]+$/u;
const memberBefore = /\.$/;
const literal = /Comment|String/;
const identifier = /^[\p{ID_Continue}$]*$/u;

// Several answers may be on screen. Only the most recently used editor
// retains a language service. Its next edit can start a fresh one after idle.
let releaseActive: (() => void) | undefined;

export function intelligence(
  language: CodingPrompt['language'],
  onUnavailable: () => void
) {
  let worker: Worker | undefined;
  let timer: number | undefined;
  let closed = false;
  let id = 0;
  const pending = new Map<number, (result: Analysis) => void>();

  function release() {
    window.clearTimeout(timer);
    worker?.terminate();
    worker = undefined;
    if (releaseActive === release) releaseActive = undefined;
    for (const finish of pending.values()) finish({});
    pending.clear();
  }
  function destroy() {
    closed = true;
    release();
  }
  function fail() {
    if (closed) return;
    destroy();
    onUnavailable();
  }
  function ask(source: string, position?: number): Promise<Analysis> {
    if (closed) return Promise.resolve({});
    try {
      if (!worker) {
        releaseActive?.();
        worker = new Worker(new URL('./service.worker.ts', import.meta.url), {
          type: 'module',
        });
        releaseActive = release;
        worker.onerror = fail;
        worker.onmessageerror = fail;
        worker.onmessage = ({
          data,
        }: MessageEvent<Analysis & { id: number; failed?: boolean }>) => {
          if (data.failed) return fail();
          pending.get(data.id)?.(data);
          pending.delete(data.id);
        };
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(
        () => (pending.size ? fail() : release()),
        60_000
      );
      const query: Query = { id: ++id, language, position, source };
      worker.postMessage(query);
      return new Promise((resolve) => pending.set(query.id, resolve));
    } catch {
      fail();
      return Promise.resolve({});
    }
  }

  async function complete(context: CompletionContext) {
    const word = context.matchBefore(wordBefore);
    if (!context.explicit) {
      if (!word && !context.matchBefore(memberBefore)) return null;
      if (
        literal.test(
          syntaxTree(context.state).resolveInner(context.pos, -1).name
        )
      )
        return null;
    }
    const { options } = await ask(context.state.doc.toString(), context.pos);
    if (context.aborted || !options?.length) return null;
    return {
      from: word?.from ?? context.pos,
      options,
      validFor: identifier,
    };
  }

  const extension = [
    autocompletion({ override: [complete] }),
    Prec.highest(keymap.of([{ key: 'Tab', run: acceptCompletion }])),
    linter(
      async (view) => (await ask(view.state.doc.toString())).diagnostics ?? [],
      { delay: 500 }
    ),
    EditorView.theme({
      '.cm-diagnostic': { overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' },
      '.cm-tooltip': {
        backgroundColor: 'var(--surface-overlay-bg)',
        borderColor: 'var(--border-overlay)',
        color: 'var(--text-primary)',
        maxWidth: 'min(30rem, 85vw)',
      },
      '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
        backgroundColor: 'var(--selection-bg)',
        color: 'var(--text-primary)',
      },
    }),
  ];
  return { destroy, extension };
}
