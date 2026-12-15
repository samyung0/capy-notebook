import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Skeleton } from '@/components/ui/feedback';
import { Icon } from '@/components/ui/Icon';
import {
  type CodingAnswer,
  type CodingCase,
  type CodingPrompt,
  type CodingSubmission,
  codingLanguageNames,
} from '@/features/questions/types';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { useHydrated } from '@/lib/useHydrated';
import { type RunResult, runCode } from './run';
import { codingPassed } from './submission';

const SourceEditor = lazy(() => import('./SourceEditor'));

/** What shows in the console of a sample run: a function's ordinary
 * printing, a program's error stream, since its printing is its answer. */
function debugPrint({ language, program }: CodingPrompt) {
  if (language === 'java')
    return program ? 'System.err.println()' : 'System.out.println()';
  if (language === 'python')
    return program ? 'print(..., file=sys.stderr)' : 'print()';
  return program ? 'console.error()' : 'console.log()';
}

function renderOutput(row: RunResult) {
  if (row.output !== null) return JSON.stringify(row.output);
  if (row.error === 'timeout') return m.coding_timeout();
  return row.detail || m.coding_error();
}

/** What one test came to: its mark on the numbered button, and its detail. */
type Outcome = {
  passed: boolean;
  label: string;
  text: string;
  console?: string;
  truncated?: boolean;
};

/** A list of tests as numbered buttons, the chosen one's values under them:
 * the sample tests while answering, and the hidden tests on results. A test
 * without its case (a member never reads a hidden pair) shows its mark only. */
function CaseList({
  title,
  summary,
  name,
  cases,
  outcomes,
  selected,
  onSelect,
}: {
  title: string;
  summary?: string;
  name: (number: number) => string;
  cases: (CodingCase | undefined)[];
  outcomes: (Outcome | undefined)[];
  selected: number;
  onSelect: (index: number) => void;
}) {
  // Marks alone have nothing to open.
  const opens = cases.some(Boolean);
  const index = selected < cases.length ? selected : 0;
  const shown = cases[index];
  const outcome = outcomes[index];
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <strong>{title}</strong>
        <span aria-live="polite" className="text-fg-muted">
          {summary}
        </span>
      </div>
      <div
        aria-label={title}
        className="grid @min-[17rem]:grid-cols-5 @min-[35rem]:grid-cols-10 grid-cols-4 gap-1.5"
        role="group"
      >
        {cases.map((_, i) => {
          const result = outcomes[i];
          const label = name(i + 1);
          return (
            <Button
              aria-label={
                result
                  ? [
                      label,
                      result.passed ? m.coding_pass() : m.coding_fail(),
                    ].join(', ')
                  : label
              }
              aria-pressed={opens ? index === i : undefined}
              className={cn(
                'h-8 w-full max-w-18 gap-1 px-1 disabled:opacity-100 aria-pressed:border-action aria-pressed:ring-1 aria-pressed:ring-action',
                result &&
                  (result.passed
                    ? 'bg-tint-success text-tint-success-fg'
                    : 'bg-tint-error text-tint-error-fg')
              )}
              disabled={!opens}
              key={i}
              onClick={() => onSelect(i)}
              size="sm"
              type="button"
              variant="outline"
            >
              {result && (
                <Icon name={result.passed ? 'check' : 'x'} size={14} />
              )}
              {i + 1}
            </Button>
          );
        })}
      </div>
      {shown && (
        <div className="grid min-w-0 gap-2 border-line border-t pt-3">
          <div className="flex items-center gap-3 font-semibold">
            {name(index + 1)}
            {outcome && (
              <span
                className={cn(
                  outcome.passed ? 'text-tint-success-fg' : 'text-tint-error-fg'
                )}
              >
                {outcome.passed ? m.coding_pass() : m.coding_fail()}
              </span>
            )}
          </div>
          <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 break-all">
            <dt className="text-fg-muted">{m.question_coding_input()}</dt>
            <dd className="max-h-32 overflow-auto whitespace-pre-wrap font-mono">
              {JSON.stringify(shown.input)}
            </dd>
            <dt className="text-fg-muted">{m.question_coding_expected()}</dt>
            <dd className="max-h-32 overflow-auto whitespace-pre-wrap font-mono">
              {JSON.stringify(shown.expected)}
            </dd>
            {outcome && (
              <>
                <dt className="text-fg-muted">{outcome.label}</dt>
                <dd className="max-h-32 overflow-auto whitespace-pre-wrap font-mono">
                  {outcome.text}
                </dd>
              </>
            )}
            {outcome?.console && (
              <>
                <dt className="text-fg-muted">{m.coding_console()}</dt>
                <dd className="min-w-0">
                  <pre
                    className="max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono"
                    dir="auto"
                  >
                    {outcome.console}
                  </pre>
                  {outcome.truncated && (
                    <span className="text-fg-muted text-xs">
                      {m.coding_console_truncated()}
                    </span>
                  )}
                </dd>
              </>
            )}
          </dl>
        </div>
      )}
    </>
  );
}

/** The hidden tests of a marked answer, the first failure open. Staff read
 * each case with the output the member's browser reported; a member reads
 * which tests passed. */
function HiddenResults({
  items,
  cases,
  outputs,
}: {
  items: boolean[];
  cases?: CodingCase[];
  outputs?: (string | null)[];
}) {
  const [selected, setSelected] = useState(() =>
    Math.max(0, items.indexOf(false))
  );
  return (
    <CaseList
      cases={items.map((_, i) => cases?.[i])}
      name={(number) => m.question_coding_test({ number })}
      onSelect={setSelected}
      outcomes={items.map((passed, i) => {
        const output = outputs?.[i];
        return {
          label: m.coding_output(),
          passed,
          text:
            typeof output === 'string'
              ? JSON.stringify(output)
              : m.coding_error(),
        };
      })}
      selected={selected}
      summary={m.coding_samples_passed({
        count: items.filter(Boolean).length,
        total: items.length,
      })}
      title={m.question_coding_hidden()}
    />
  );
}

export function CodingRunner({
  prompt,
  value,
  onChange,
  review,
  disabled,
  items,
  pending,
}: {
  /** Staff's results carry the key: the hidden cases with their answers. */
  prompt: CodingPrompt | CodingAnswer;
  value?: CodingSubmission;
  onChange: (value: CodingSubmission) => void;
  review: boolean;
  disabled: boolean;
  items?: boolean[];
  pending?: boolean;
}) {
  const source = value?.source ?? prompt.starter;
  const hydrated = useHydrated();
  const active = useRef<AbortController | null>(null);
  const [running, setRunning] = useState(false);
  const [rows, setRows] = useState<RunResult[]>([]);
  const [selected, setSelected] = useState(0);
  const [failure, setFailure] = useState('');
  const passed = (row: RunResult, i: number) =>
    codingPassed(prompt.program, row.output, prompt.samples[i].expected);
  useEffect(() => () => active.current?.abort(), []);
  function stop() {
    active.current?.abort();
    active.current = null;
    setRunning(false);
  }
  function edit(code: string) {
    stop();
    setRows([]);
    setFailure('');
    onChange({ source: code });
  }
  async function run() {
    if (running) {
      stop();
      return;
    }
    if (!value) onChange({ source });
    const controller = new AbortController();
    active.current = controller;
    setRunning(true);
    setRows([]);
    setFailure('');
    try {
      const results = await runCode(
        prompt,
        source,
        prompt.samples.map((c) => c.input),
        controller.signal,
        true
      );
      if (controller.signal.aborted) return;
      const first = results[0];
      if (first?.output === null && first.error === 'compile') {
        setFailure(first.detail || m.coding_error());
        return;
      }
      setRows(results);
      const firstFailure = results.findIndex((result, i) => !passed(result, i));
      if (firstFailure >= 0) setSelected(firstFailure);
    } catch {
      if (!controller.signal.aborted) setFailure(m.coding_unavailable());
    } finally {
      if (active.current === controller) stop();
    }
  }
  const fallback = (
    <pre className="max-h-96 overflow-auto p-3 text-sm">{source}</pre>
  );
  // Stands in while the editor loads, and in the server HTML and the
  // hydration pass, which cannot wait on its chunk. Invisible copies of the
  // starter (the editor's font, line height and padding, within its minimum
  // and maximum) and of the Code help row give it the editor's height.
  const loading = (
    <Skeleton className="rounded-none">
      <pre className="invisible max-h-104 min-h-40 overflow-hidden py-3 font-mono text-sm leading-[1.4]">
        {/* A final line break is a line in the editor too. */}
        {source.endsWith('\n') ? `${source} ` : source}
      </pre>
      {prompt.language !== 'java' && (
        <div className="invisible flex flex-wrap items-center gap-x-3 gap-y-1 border-t px-3 py-2">
          <span className="flex items-center gap-2">
            <span className="h-4.5 w-7.5" />
            <span className="font-medium text-sm">{m.coding_help()}</span>
          </span>
          <span className="text-xs">{m.coding_help_hint()}</span>
        </div>
      )}
    </Skeleton>
  );
  return (
    <section className="grid min-w-0 gap-3 text-sm">
      {!review && (
        <p className="text-fg-muted">
          {prompt.program
            ? prompt.language === 'java'
              ? m.coding_program_java_hint()
              : m.coding_program_hint()
            : prompt.language === 'java'
              ? m.question_coding_java_hint()
              : m.question_coding_hint()}{' '}
          {m.coding_console_hint({ method: debugPrint(prompt) })}
        </p>
      )}
      <div className="min-w-0 overflow-hidden rounded-lg border border-line bg-surface">
        <div className="flex flex-wrap items-center justify-between gap-2 border-line border-b bg-page px-3 py-2">
          <strong>{codingLanguageNames[prompt.language]}</strong>
          {!review && (
            <Button
              disabled={disabled || !source.trim()}
              onClick={run}
              size="sm"
              type="button"
              variant="outline"
            >
              {running ? m.coding_stop() : m.coding_run()}
            </Button>
          )}
        </div>
        {review && !value ? (
          <p className="p-3 text-fg-muted">{m.assignment_not_answered()}</p>
        ) : review || disabled ? (
          fallback
        ) : hydrated ? (
          <Suspense fallback={loading}>
            <SourceEditor
              language={prompt.language}
              onChange={edit}
              program={prompt.program}
              value={source}
            />
          </Suspense>
        ) : (
          loading
        )}
      </div>
      <div className="@container grid min-w-0 gap-3">
        {failure && (
          <p
            className="whitespace-pre-wrap break-words font-mono text-tint-error-fg"
            role="alert"
          >
            {failure}
          </p>
        )}
        <CaseList
          cases={prompt.samples}
          name={(number) => m.question_coding_sample({ number })}
          onSelect={setSelected}
          outcomes={prompt.samples.map((_, i) => {
            const row = rows[i];
            return (
              row && {
                console: row.console,
                label:
                  row.output === null && row.error !== 'invalid'
                    ? m.coding_runtime_error()
                    : m.coding_actual(),
                passed: passed(row, i),
                text: renderOutput(row),
                truncated: row.truncated,
              }
            );
          })}
          selected={selected}
          summary={
            rows.length > 0
              ? m.coding_samples_passed({
                  count: rows.filter(passed).length,
                  total: rows.length,
                })
              : undefined
          }
          title={m.question_coding_samples()}
        />
        {pending && <p>{m.coding_pending()}</p>}
        {items && items.length > 0 && (
          <HiddenResults
            cases={'hidden' in prompt ? prompt.hidden : undefined}
            items={items}
            outputs={value?.outputs}
          />
        )}
      </div>
    </section>
  );
}
