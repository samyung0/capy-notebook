import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import {
  type CodingPrompt,
  type CodingSubmission,
  codingLanguageNames,
} from '@/features/questions/types';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { type RunResult, runCode } from './run';

const SourceEditor = lazy(() => import('./SourceEditor'));

function renderOutput(row: RunResult) {
  if (row.output !== null) return JSON.stringify(row.output);
  if (row.error === 'timeout') return m.coding_timeout();
  if (row.error === 'invalid') return m.coding_invalid();
  return row.detail || m.coding_error();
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
  prompt: CodingPrompt;
  value?: CodingSubmission;
  onChange: (value: CodingSubmission) => void;
  review: boolean;
  disabled: boolean;
  items?: boolean[];
  pending?: boolean;
}) {
  const source = value?.source ?? prompt.starter;
  const active = useRef<AbortController | null>(null);
  const [running, setRunning] = useState(false);
  const [rows, setRows] = useState<RunResult[]>([]);
  const [failed, setFailed] = useState(false);
  useEffect(() => () => active.current?.abort(), []);
  function stop() {
    active.current?.abort();
    active.current = null;
    setRunning(false);
  }
  function edit(code: string) {
    stop();
    setRows([]);
    setFailed(false);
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
    setFailed(false);
    try {
      const results = await runCode(
        prompt.language,
        source,
        prompt.samples.map((c) => c.input),
        controller.signal,
        true
      );
      if (!controller.signal.aborted) setRows(results);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (active.current === controller) stop();
    }
  }
  const fallback = (
    <pre className="max-h-96 overflow-auto p-3 text-sm">{source}</pre>
  );
  return (
    <section className="grid min-w-0 gap-3 text-sm">
      {!review && (
        <p className="text-fg-muted">
          {m.question_coding_hint()}{' '}
          {m.coding_console_hint({
            method: prompt.language === 'python' ? 'print()' : 'console.log()',
          })}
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
        ) : (
          <Suspense fallback={fallback}>
            <SourceEditor
              language={prompt.language}
              onChange={edit}
              value={source}
            />
          </Suspense>
        )}
      </div>
      <div aria-live="polite" className="grid min-w-0 gap-2">
        {failed && (
          <p className="text-tint-error-fg">{m.coding_unavailable()}</p>
        )}
        {prompt.samples.map(({ input, expected }, i) => {
          const row = rows[i];
          const passed = row?.output === expected;
          return (
            <details
              className="min-w-0 rounded-lg border border-line px-3 py-2"
              key={i}
              open={i === 0 || (!!row && !passed)}
            >
              <summary className="cursor-pointer font-semibold">
                {m.question_coding_sample({ number: i + 1 })}
                {row && (
                  <span
                    className={cn(
                      'ms-3',
                      passed ? 'text-tint-success-fg' : 'text-tint-error-fg'
                    )}
                  >
                    {passed ? m.coding_pass() : m.coding_fail()}
                  </span>
                )}
              </summary>
              <dl className="mt-2 grid min-w-0 gap-1 break-all sm:grid-cols-[auto_1fr] sm:gap-x-4">
                <dt className="text-fg-muted">{m.question_coding_input()}</dt>
                <dd className="whitespace-pre-wrap font-mono">
                  {JSON.stringify(input)}
                </dd>
                <dt className="text-fg-muted">
                  {m.question_coding_expected()}
                </dt>
                <dd className="whitespace-pre-wrap font-mono">
                  {JSON.stringify(expected)}
                </dd>
                {row && (
                  <>
                    <dt className="text-fg-muted">{m.coding_actual()}</dt>
                    <dd className="whitespace-pre-wrap font-mono">
                      {renderOutput(row)}
                    </dd>
                  </>
                )}
              </dl>
              {row?.console && (
                <div className="mt-2 min-w-0 rounded-md border border-line bg-page">
                  <div className="flex flex-wrap justify-between gap-1 border-line border-b px-2 py-1 text-fg-muted text-xs">
                    <strong>{m.coding_console()}</strong>
                    {row.truncated && (
                      <span>{m.coding_console_truncated()}</span>
                    )}
                  </div>
                  <pre
                    aria-live="off"
                    className="max-h-40 overflow-auto whitespace-pre-wrap break-all p-2 font-mono"
                    dir="auto"
                  >
                    {row.console}
                  </pre>
                </div>
              )}
            </details>
          );
        })}
        {pending && <p>{m.coding_pending()}</p>}
        {items && items.length > 0 && (
          <strong>
            {m.question_coding_passed({
              count: items.filter(Boolean).length,
              total: items.length,
            })}
          </strong>
        )}
      </div>
    </section>
  );
}
