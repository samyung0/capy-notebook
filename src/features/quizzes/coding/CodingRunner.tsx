import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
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
  const [selected, setSelected] = useState(0);
  const index = selected < prompt.samples.length ? selected : 0;
  const sample = prompt.samples[index];
  const row = rows[index];
  const [failure, setFailure] = useState('');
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
        prompt.language,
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
      const firstFailure = results.findIndex(
        (result, i) => result.output !== prompt.samples[i].expected
      );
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
  return (
    <section className="grid min-w-0 gap-3 text-sm">
      {!review && (
        <p className="text-fg-muted">
          {prompt.language === 'java'
            ? m.question_coding_java_hint()
            : m.question_coding_hint()}{' '}
          {m.coding_console_hint({
            method:
              prompt.language === 'java'
                ? 'System.out.println()'
                : prompt.language === 'python'
                  ? 'print()'
                  : 'console.log()',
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
      <div className="@container grid min-w-0 gap-3">
        {failure && (
          <p
            className="whitespace-pre-wrap break-words font-mono text-tint-error-fg"
            role="alert"
          >
            {failure}
          </p>
        )}
        <div className="flex items-center justify-between gap-2">
          <strong>{m.question_coding_samples()}</strong>
          <span aria-live="polite" className="text-fg-muted">
            {rows.length > 0 &&
              m.coding_samples_passed({
                count: rows.filter(
                  (result, i) => result.output === prompt.samples[i].expected
                ).length,
                total: rows.length,
              })}
          </span>
        </div>
        <div
          aria-label={m.question_coding_samples()}
          className="grid @min-[17rem]:grid-cols-5 @min-[35rem]:grid-cols-10 grid-cols-4 gap-1.5"
          role="group"
        >
          {prompt.samples.map(({ expected }, i) => {
            const result = rows[i];
            const passed = result?.output === expected;
            const label = m.question_coding_sample({ number: i + 1 });
            return (
              <Button
                aria-label={
                  result
                    ? [label, passed ? m.coding_pass() : m.coding_fail()].join(
                        ', '
                      )
                    : label
                }
                aria-pressed={index === i}
                className={cn(
                  'h-8 w-full max-w-18 gap-1 px-1 aria-pressed:border-action aria-pressed:ring-1 aria-pressed:ring-action',
                  result &&
                    (passed
                      ? 'bg-tint-success text-tint-success-fg'
                      : 'bg-tint-error text-tint-error-fg')
                )}
                key={i}
                onClick={() => setSelected(i)}
                size="sm"
                type="button"
                variant="outline"
              >
                {result && <Icon name={passed ? 'check' : 'x'} size={14} />}
                {i + 1}
              </Button>
            );
          })}
        </div>
        {sample && (
          <div className="grid min-w-0 gap-2 border-line border-t pt-3">
            <div className="flex items-center gap-3 font-semibold">
              {m.question_coding_sample({ number: index + 1 })}
              {row && (
                <span
                  className={
                    row.output === sample.expected
                      ? 'text-tint-success-fg'
                      : 'text-tint-error-fg'
                  }
                >
                  {row.output === sample.expected
                    ? m.coding_pass()
                    : m.coding_fail()}
                </span>
              )}
            </div>
            <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 break-all">
              <dt className="text-fg-muted">{m.question_coding_input()}</dt>
              <dd className="max-h-32 overflow-auto whitespace-pre-wrap font-mono">
                {JSON.stringify(sample.input)}
              </dd>
              <dt className="text-fg-muted">{m.question_coding_expected()}</dt>
              <dd className="max-h-32 overflow-auto whitespace-pre-wrap font-mono">
                {JSON.stringify(sample.expected)}
              </dd>
              {row && (
                <>
                  <dt className="text-fg-muted">
                    {row.output === null && row.error !== 'invalid'
                      ? m.coding_runtime_error()
                      : m.coding_actual()}
                  </dt>
                  <dd className="max-h-32 overflow-auto whitespace-pre-wrap font-mono">
                    {renderOutput(row)}
                  </dd>
                </>
              )}
              {row?.console && (
                <>
                  <dt className="text-fg-muted">{m.coding_console()}</dt>
                  <dd className="min-w-0">
                    <pre
                      className="max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono"
                      dir="auto"
                    >
                      {row.console}
                    </pre>
                    {row.truncated && (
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
