import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from '@codemirror/commands';
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import {
  bracketMatching,
  defaultHighlightStyle,
  syntaxHighlighting,
} from '@codemirror/language';
import { Compartment, EditorState, Transaction } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import {
  CODING_SOURCE_MAX,
  type CodingPrompt,
} from '@/features/questions/types';
import { m } from '@/i18n';

export default function SourceEditor({
  label = m.coding_editor(),
  language,
  value,
  onChange,
}: {
  label?: string;
  language: CodingPrompt['language'];
  value: string;
  onChange: (code: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const [tooLong, setTooLong] = useState(false);
  const [help, setHelp] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [tools] = useState(() => new Compartment());
  const initial = useEffectEvent(() => value);
  const changed = useEffectEvent(onChange);
  useEffect(() => {
    if (!host.current) return;
    const editor = new EditorView({
      doc: initial(),
      extensions: [
        language === 'javascript' ? javascript() : python(),
        history(),
        tools.of([]),
        lineNumbers(),
        bracketMatching(),
        syntaxHighlighting(defaultHighlightStyle),
        keymap.of([indentWithTab, ...historyKeymap, ...defaultKeymap]),
        EditorView.contentAttributes.of({ 'aria-label': label }),
        EditorView.theme({
          '.cm-content': { minHeight: '10rem', padding: '12px 0' },
          '.cm-cursor': { borderColor: 'currentColor' },
          '.cm-gutters': {
            background: 'transparent',
            border: 'none',
            color: 'var(--color-fg-muted)',
          },
          '.cm-lineNumbers .cm-gutterElement': { padding: '0 12px' },
          '.cm-scroller': { maxHeight: '26rem', overflow: 'auto' },
          '&': { fontSize: '14px' },
        }),
        EditorState.changeFilter.of((tr) => {
          if (!tr.docChanged) return true;
          const valid =
            tr.newDoc.length <= CODING_SOURCE_MAX ||
            Array.from(tr.newDoc.toString()).length <= CODING_SOURCE_MAX;
          setTooLong(!valid);
          return valid;
        }),
        EditorView.updateListener.of((update) => {
          if (
            update.docChanged &&
            !update.transactions.some((t) => t.annotation(Transaction.remote))
          )
            changed(update.state.doc.toString());
        }),
      ],
      parent: host.current,
    });
    view.current = editor;
    return () => {
      editor.destroy();
      view.current = null;
    };
  }, [language, label, tools]);
  useEffect(() => {
    const editor = view.current;
    if (!help || !editor) return;
    let cancelled = false;
    let destroy: (() => void) | undefined;
    function fail() {
      if (cancelled) return;
      setUnavailable(true);
      setHelp(false);
    }
    import('./intelligence')
      .then(({ intelligence }) => {
        if (cancelled) return;
        const service = intelligence(language, fail);
        destroy = service.destroy;
        editor.dispatch({ effects: tools.reconfigure(service.extension) });
      })
      .catch(fail);
    return () => {
      cancelled = true;
      destroy?.();
      if (view.current === editor)
        editor.dispatch({ effects: tools.reconfigure([]) });
    };
  }, [help, language, label, tools]);
  useEffect(() => {
    const editor = view.current;
    if (editor && editor.state.doc.toString() !== value)
      editor.dispatch({
        annotations: [
          Transaction.remote.of(true),
          Transaction.addToHistory.of(false),
        ],
        changes: { from: 0, insert: value, to: editor.state.doc.length },
      });
  }, [value]);
  return (
    <>
      <div className="min-w-0" ref={host} />
      <div className="flex flex-wrap items-center justify-end gap-2 border-line border-t px-2 py-1.5">
        {unavailable && (
          <span className="text-sm text-tint-error-fg" role="alert">
            {m.coding_help_unavailable()}
          </span>
        )}
        <Button
          aria-pressed={help}
          className="aria-pressed:bg-tint-accent-1 aria-pressed:text-tint-accent-1-fg"
          onClick={() => {
            setUnavailable(false);
            setHelp(!help);
          }}
          size="sm"
          title={m.coding_help_hint()}
          type="button"
          variant="outline"
        >
          {m.coding_help()}
        </Button>
      </div>
      {tooLong && (
        <p className="p-2 text-sm text-tint-error-fg" role="alert">
          {m.coding_limit()}
        </p>
      )}
    </>
  );
}
