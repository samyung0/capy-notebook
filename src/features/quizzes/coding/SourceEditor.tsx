import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from '@codemirror/commands';
import { java } from '@codemirror/lang-java';
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import {
  bracketMatching,
  HighlightStyle,
  syntaxHighlighting,
} from '@codemirror/language';
import { Compartment, EditorState, Transaction } from '@codemirror/state';
import {
  drawSelection,
  EditorView,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { tags as t } from '@lezer/highlight';
import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { Switch } from '@/components/ui/Switch';
import {
  CODING_SOURCE_MAX,
  type CodingPrompt,
} from '@/features/questions/types';
import { m } from '@/i18n';

const catppuccin = [
  syntaxHighlighting(
    HighlightStyle.define([
      { color: 'var(--ctp-mauve)', tag: t.keyword },
      {
        color: 'var(--ctp-blue)',
        tag: [t.function(t.variableName), t.function(t.propertyName)],
      },
      { color: 'var(--ctp-yellow)', tag: [t.typeName, t.className] },
      {
        color: 'var(--ctp-peach)',
        tag: [t.number, t.bool, t.atom, t.null, t.self],
      },
      { color: 'var(--ctp-green)', tag: [t.string, t.character] },
      { color: 'var(--ctp-teal)', tag: [t.operator, t.escape, t.regexp] },
      {
        color: 'color-mix(in srgb, var(--ctp-overlay1) 60%, var(--ctp-text))',
        fontStyle: 'italic',
        tag: t.comment,
      },
      { color: 'var(--ctp-red)', tag: t.invalid },
    ])
  ),
  drawSelection({ cursorBlinkRate: 0 }),
  EditorView.theme({
    '.cm-content': { minHeight: '10rem', padding: '12px 0' },
    '.cm-cursor, .cm-dropCursor': { borderLeft: '2px solid var(--ctp-mauve)' },
    '.cm-gutters': {
      backgroundColor: 'var(--ctp-base)',
      border: 'none',
      color: 'var(--ctp-overlay1)',
    },
    '.cm-lineNumbers .cm-gutterElement': { padding: '0 12px' },
    '.cm-scroller': {
      fontFamily: 'var(--font-mono)',
      fontVariantLigatures: 'none',
      maxHeight: '26rem',
      overflow: 'auto',
    },
    '&': {
      backgroundColor: 'var(--ctp-base)',
      color: 'var(--ctp-text)',
      fontSize: '14px',
    },
    '&.cm-focused': { outline: 'none' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground':
      {
        backgroundColor: 'color-mix(in srgb, var(--ctp-blue) 22%, transparent)',
      },
  }),
];

export default function SourceEditor({
  label = m.coding_editor(),
  language,
  program = false,
  value,
  onChange,
}: {
  label?: string;
  language: CodingPrompt['language'];
  /** A whole program: code help knows the Node layer, not the debug console. */
  program?: boolean;
  value: string;
  onChange: (code: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const [tooLong, setTooLong] = useState(false);
  const helpId = useId();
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
        language === 'java'
          ? java()
          : language === 'python'
            ? python()
            : javascript({ typescript: language === 'typescript' }),
        history(),
        tools.of([]),
        lineNumbers(),
        bracketMatching(),
        catppuccin,
        keymap.of([indentWithTab, ...historyKeymap, ...defaultKeymap]),
        EditorView.contentAttributes.of({ 'aria-label': label }),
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
    if (!help || !editor || language === 'java') return;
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
        const service = intelligence(language, program, fail);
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
  }, [help, language, program, label, tools]);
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
      {language !== 'java' && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-line border-t px-3 py-2">
          <div className="flex items-center gap-2">
            <Switch
              aria-describedby={helpId + '-hint'}
              checked={help}
              id={helpId}
              onCheckedChange={(checked) => {
                setUnavailable(false);
                setHelp(checked);
              }}
              size="sm"
            />
            <label
              className="cursor-pointer font-medium text-sm"
              htmlFor={helpId}
            >
              {m.coding_help()}
            </label>
          </div>
          <span className="text-fg-muted text-xs" id={helpId + '-hint'}>
            {m.coding_help_hint()}
          </span>
          {unavailable && (
            <span className="text-sm text-tint-error-fg" role="alert">
              {m.coding_help_unavailable()}
            </span>
          )}
        </div>
      )}
      {tooLong && (
        <p className="p-2 text-sm text-tint-error-fg" role="alert">
          {m.coding_limit()}
        </p>
      )}
    </>
  );
}
