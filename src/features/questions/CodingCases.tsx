import { zodResolver } from '@hookform/resolvers/zod';
import { useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { Accordion } from '@/components/ui/Accordion';
import { Button } from '@/components/ui/Button';
import { ButtonGroup } from '@/components/ui/ButtonGroup';
import { IconButton } from '@/components/ui/IconButton';
import { CharCount, InputError } from '@/components/ui/Input';
import {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/Popover';
import { Textarea } from '@/components/ui/TextArea';
import { m } from '@/i18n';
import { PREF_KEYS, useLocalPref } from '@/lib/localPrefs';
import { textLength } from '@/lib/textLength';
import {
  CODING_CASES_MAX,
  CODING_TEXT_MAX,
  type CodingAnswer,
  type CodingCase,
} from './types';
import { codingCases } from './validation';

type Cases = Pick<CodingAnswer, 'samples' | 'hidden'>;
type View = 'table' | 'json';
const PAGE_SIZE = 5;

/** Expand into a portal so long case data never changes the row's height. */
function Cell({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (text: string) => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [tooLong, setTooLong] = useState(false);
  return (
    <td className="border-line border-l p-1 [&>span]:flex">
      <Popover onOpenChange={() => setTooLong(false)}>
        <PopoverTrigger asChild>
          <button
            aria-label={label}
            className="h-9 w-full min-w-0 cursor-text truncate whitespace-pre rounded-input px-2 text-left font-mono text-[13px] outline-none hover:bg-page focus-visible:ring-2 focus-visible:ring-action data-[state=open]:bg-page"
            type="button"
          >
            {JSON.stringify(value)}
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          aria-label={label}
          className="w-[min(24rem,calc(100vw-1.5rem))]"
          collisionPadding={12}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            input.current?.focus({ preventScroll: true });
          }}
        >
          <div className="flex items-center gap-2">
            <span className="flex-1 font-semibold text-sm">{label}</span>
            <CharCount max={CODING_TEXT_MAX} value={textLength(value)} />
            <PopoverClose asChild>
              <IconButton
                icon="x"
                label={m.action_close()}
                size="toolbar"
                type="button"
                variant="outline"
              />
            </PopoverClose>
          </div>
          <Textarea
            aria-invalid={tooLong}
            aria-label={label}
            autoCapitalize="off"
            autoCorrect="off"
            className="max-h-[min(14rem,40dvh)] min-h-24 font-mono text-sm"
            onChange={(e) => {
              const text = e.target.value;
              const over = textLength(text) > CODING_TEXT_MAX;
              setTooLong(over);
              if (!over) onChange(text);
            }}
            ref={input}
            spellCheck={false}
            value={value}
          />
          {tooLong && (
            <InputError>{m.question_validation_text_too_long()}</InputError>
          )}
        </PopoverContent>
      </Popover>
    </td>
  );
}

function CaseTable({
  cases,
  label,
  add,
  onChange,
}: {
  cases: CodingCase[];
  label: string;
  add: string;
  onChange: (next: CodingCase[]) => void;
}) {
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(cases.length / PAGE_SIZE));
  const current = Math.min(page, pages - 1);
  const start = current * PAGE_SIZE;
  const columns = {
    expected: m.question_coding_expected(),
    input: m.question_coding_input(),
  };
  return (
    <>
      <div className="overflow-hidden rounded-card border border-line">
        <table
          aria-label={label}
          className="w-full table-fixed border-collapse text-left text-sm"
        >
          <thead className="bg-page text-fg-muted text-xs">
            <tr>
              <th className="w-8 py-2 text-center" scope="col">
                #
              </th>
              <th className="border-line border-l px-2 py-2" scope="col">
                {columns.input}
              </th>
              <th className="border-line border-l px-2 py-2" scope="col">
                {columns.expected}
              </th>
              <th className="w-10" scope="col">
                <span className="sr-only">{m.action_remove()}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {cases.slice(start, start + PAGE_SIZE).map((row, at) => {
              const index = start + at;
              const number = index + 1;
              return (
                <tr className="border-line border-t" key={index}>
                  <th
                    className="text-center font-medium text-fg-muted text-xs"
                    scope="row"
                  >
                    {number}
                  </th>
                  {(['input', 'expected'] as const).map((column) => (
                    <Cell
                      key={column}
                      label={m.question_ui_grid_cell({
                        column: columns[column],
                        row: m.question_coding_test({ number }),
                      })}
                      onChange={(value) =>
                        onChange(
                          cases.map((item, i) =>
                            i === index ? { ...item, [column]: value } : item
                          )
                        )
                      }
                      value={row[column]}
                    />
                  ))}
                  <td className="text-center">
                    <IconButton
                      className="text-fg-muted hover:text-tint-error-fg"
                      disabled={cases.length === 1}
                      icon="trash"
                      label={m.question_ui_remove_item({ label, number })}
                      onClick={() =>
                        onChange(cases.filter((_, i) => i !== index))
                      }
                      size="toolbar"
                      type="button"
                      variant="outline"
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          className="px-2.5"
          disabled={cases.length >= CODING_CASES_MAX}
          iconLeft="plus"
          onClick={() => {
            setPage(Math.floor(cases.length / PAGE_SIZE));
            onChange([...cases, { expected: '', input: '' }]);
          }}
          size="sm"
          type="button"
          variant="outline"
        >
          {add}
        </Button>
        {pages > 1 && (
          <div className="ml-auto flex items-center gap-2">
            <span aria-live="polite" className="t-meta text-fg-muted">
              {m.question_coding_page({ page: current + 1, pages })}
            </span>
            <ButtonGroup>
              <IconButton
                disabled={current === 0}
                icon="navigationBack"
                label={m.action_previous()}
                onClick={() => setPage(current - 1)}
                size="toolbar"
                type="button"
                variant="outline"
              />
              <IconButton
                disabled={current + 1 === pages}
                icon="navigationForward"
                label={m.action_next()}
                onClick={() => setPage(current + 1)}
                size="toolbar"
                type="button"
                variant="outline"
              />
            </ButtonGroup>
          </div>
        )}
      </div>
    </>
  );
}

const caseJSON = (cases: CodingCase[]) =>
  JSON.stringify(cases, ['input', 'expected'], 2);

// Use exactly the same case schema as saving a question, including empty strings.
const bulkSchema = z.object({
  raw: z.string().transform((text, ctx) => {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      ctx.addIssue({
        code: 'custom',
        message: m.question_coding_json_invalid(),
      });
      return z.NEVER;
    }
    const parsed = codingCases.safeParse(json);
    if (parsed.success) return parsed.data;
    const [index] = parsed.error.issues[0].path;
    ctx.addIssue({
      code: 'custom',
      message:
        typeof index === 'number'
          ? m.question_coding_json_row({
              max: CODING_TEXT_MAX,
              number: index + 1,
            })
          : Array.isArray(json)
            ? m.question_coding_json_count({ max: CODING_CASES_MAX })
            : m.question_coding_json_invalid(),
    });
    return z.NEVER;
  }),
});

export function CodingCases({
  samples,
  hidden,
  onChange,
}: Cases & { onChange: (next: Cases) => void }) {
  const [open, setOpen] = useState(true);
  const [group, setGroup] = useState<keyof Cases>('samples');
  const [view, setView] = useLocalPref<View>(
    PREF_KEYS.codingCasesView,
    'table',
    (v): v is View => v === 'table' || v === 'json'
  );
  const groups = { hidden, samples };
  const cases = groups[group];
  const labels = {
    hidden: m.question_coding_hidden(),
    samples: m.question_coding_samples(),
  };
  const change = (next: CodingCase[]) => onChange({ ...groups, [group]: next });
  const raw = view === 'json' ? caseJSON(cases) : '';
  const {
    formState: { errors, isDirty },
    register,
    handleSubmit,
    reset,
  } = useForm({
    resetOptions: { keepDirtyValues: true },
    resolver: zodResolver(bulkSchema),
    values: { raw },
  });
  // Preserve a draft across live updates. Only Apply or Cancel may replace it.
  const replaceDraft = (text: string) =>
    reset({ raw: text }, { keepDirtyValues: false });
  const apply = handleSubmit(({ raw: next }) => {
    change(next);
    replaceDraft(caseJSON(next));
  });
  return (
    <Accordion
      className="font-semibold"
      label={
        <>
          {m.question_coding_cases()}{' '}
          <span className="text-fg-muted">
            {samples.length + hidden.length}
          </span>
        </>
      }
      onToggle={() => setOpen(!open)}
      open={open}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ButtonGroup aria-label={m.question_coding_cases()}>
          {(['samples', 'hidden'] as const).map((key) => (
            <Button
              aria-pressed={group === key}
              className="px-2.5 aria-pressed:bg-tint-accent-1 aria-pressed:text-tint-accent-1-fg"
              disabled={isDirty}
              key={key}
              onClick={() => setGroup(key)}
              size="sm"
              type="button"
              variant="outline"
            >
              {labels[key]} · {groups[key].length}
            </Button>
          ))}
        </ButtonGroup>
        <ButtonGroup aria-label={m.question_coding_view()}>
          {(['table', 'json'] as const).map((key) => (
            <Button
              aria-pressed={view === key}
              className="px-2.5 aria-pressed:bg-tint-accent-1 aria-pressed:text-tint-accent-1-fg"
              disabled={isDirty}
              iconLeft={key === 'table' ? 'table' : 'braces'}
              key={key}
              onClick={() => setView(key)}
              size="sm"
              type="button"
              variant="outline"
            >
              {key === 'table' ? m.question_ui_table() : 'JSON'}
            </Button>
          ))}
        </ButtonGroup>
      </div>
      <p className="text-fg-muted text-sm">
        {group === 'samples'
          ? m.question_coding_samples_hint()
          : m.question_coding_hidden_hint()}
      </p>
      {view === 'table' ? (
        <CaseTable
          add={
            group === 'samples'
              ? m.question_coding_add_sample()
              : m.question_coding_add_hidden()
          }
          cases={cases}
          key={group}
          label={labels[group]}
          onChange={change}
        />
      ) : (
        <>
          <p className="text-fg-muted text-sm">
            {m.question_coding_json_hint({ max: CODING_CASES_MAX })}
          </p>
          <Textarea
            aria-invalid={!!errors.raw}
            aria-label={`${labels[group]} JSON`}
            autoCapitalize="off"
            autoCorrect="off"
            className="h-56 max-h-96 resize-y font-mono text-[13px]"
            spellCheck={false}
            wrap="off"
            {...register('raw')}
          />
          <InputError>{errors.raw?.message}</InputError>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {isDirty && (
              <span className="t-meta mr-auto text-fg-muted">
                {m.question_coding_json_pending()}
              </span>
            )}
            <Button
              disabled={!isDirty}
              onClick={() => replaceDraft(raw)}
              size="sm"
              type="button"
              variant="outline"
            >
              {m.action_cancel()}
            </Button>
            <Button
              disabled={!isDirty}
              onClick={() => void apply()}
              size="sm"
              type="button"
            >
              {m.action_apply()}
            </Button>
          </div>
        </>
      )}
    </Accordion>
  );
}
