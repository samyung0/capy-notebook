import { zodResolver } from '@hookform/resolvers/zod';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Controller,
  type FieldPath,
  useFieldArray,
  useForm,
  useWatch,
} from 'react-hook-form';
import { Button } from '@/components/ui/Button';

import { Icon } from '@/components/ui/Icon';
import { Input, InputError } from '@/components/ui/Input';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/Popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/Select';

import { ToolbarButton } from '@/components/ui/ToolbarButton';
import { ChoiceMarker } from '@/features/questions/ChoiceMarker';
import { TextView } from '@/features/questions/TextView';
import type { Question } from '@/features/questions/types';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import {
  calculate,
  type FormulaForm,
  formulaDraft,
  readForm,
  variable,
} from './calculation';

function FormulaInput({
  label,
  value,
  onChange,
  names,
}: {
  label: string;
  value: string;
  onChange: (s: string) => void;
  names: string[];
}) {
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  function insert(token: string) {
    const el = input.current;
    if (!el) return;
    const a = el.selectionStart ?? value.length,
      b = el.selectionEnd ?? a;
    const fn = token.endsWith('()');
    const text = fn ? token.slice(0, -1) + value.slice(a, b) + ')' : token;
    onChange(value.slice(0, a) + text + value.slice(b));
    setOpen(false);
    requestAnimationFrame(() => {
      el.focus();
      const pos = a + text.length - (fn && a === b ? 1 : 0);
      el.setSelectionRange(pos, pos);
    });
  }
  return (
    <div className="relative min-w-0">
      <Input
        aria-label={label}
        autoComplete="off"
        className="font-mono text-sm"
        onChange={(e) => onChange(e.target.value)}
        placeholder={m.calc_expression()}
        ref={input}
        spellCheck={false}
        value={value}
        wrapperClassName="pr-10"
      />
      <div className="absolute inset-y-0 right-0 flex items-center">
        <Popover onOpenChange={setOpen} open={open}>
          <PopoverTrigger asChild>
            <button
              aria-label={m.calc_insert()}
              className="h-8 w-10 rounded-input font-serif text-base text-fg-muted italic hover:bg-surface-hover-bg hover:text-fg"
              type="button"
            >
              ƒx
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            className="flex w-60 flex-col gap-2 p-3"
            onCloseAutoFocus={(e) => e.preventDefault()}
          >
            {[
              names.filter(Boolean),
              ['+', '-', '*', '/', '^', '(', ')'],
              ['sqrt()', 'round()', 'abs()'],
            ].map(
              (group, i) =>
                group.length > 0 && (
                  <div className="flex flex-wrap gap-1" key={i}>
                    {group.map((token, j) => (
                      <Button
                        className="min-w-6 px-1.5 font-mono"
                        key={j}
                        onClick={() => insert(token)}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        {token}
                      </Button>
                    ))}
                  </div>
                )
            )}
          </PopoverContent>
        </Popover>
      </div>
    </div>
  );
}

/** A variable row's typed fields, each with its own error. */
const ROW_FIELDS = ['name', 'start', 'end', 'step', 'values'] as const;
const RANGE_FIELDS = ['start', 'end', 'step'] as const;

export function CalculatedFields({
  raw,
  question,
  write,
  head,
  renderText,
}: {
  raw: string;
  question: Question;
  write: (q: Question) => boolean;
  head: HTMLElement | null;
  renderText: (
    text: string,
    change: (text: string) => void,
    solution: boolean
  ) => ReactNode;
}) {
  const [index, select] = useState(0);
  const [defaults] = useState(() => readForm(raw));
  const { register, control, setValue, reset, formState, trigger } = useForm({
    defaultValues: defaults,
    mode: 'onChange',
    resolver: zodResolver(formulaDraft),
  });
  const { errors } = formState;
  const variables = useFieldArray({ control, name: 'variables' });
  const choices = useFieldArray({ control, name: 'choices' });
  const fields = useWatch({ control }) as typeof defaults;
  // The fields showing an error. onChange re-checks only the field typed in,
  // so these re-check on every change, and one that another field fixed
  // clears (Epo 2026-12-21, "Editor messages").
  const failing = useRef<FieldPath<FormulaForm>[]>([]);
  failing.current = fields.variables.flatMap((_, i) =>
    ROW_FIELDS.filter((key) => errors.variables?.[i]?.[key]).map(
      (key) => `variables.${i}.${key}` as const
    )
  );
  if (errors.tolerance) failing.current.push('tolerance');
  const names = fields.variables.map((v) => v.name);
  const result = useMemo(() => {
    try {
      return calculate(fields);
    } catch {
      return null;
    }
  }, [fields]);
  const count = result?.rows.length ?? 0;
  const row = count ? result?.rows[index % count] : undefined;
  const answer = row?.answer;

  // Keep partial expressions local. Own writes must not reset the active field
  // or move the caret. A different key from undo or a collaborator replaces it.
  const held = useRef(raw);
  const last = useRef(fields);
  useEffect(() => {
    if (held.current !== raw) {
      held.current = raw;
      reset(readForm(raw));
      return;
    }
    if (last.current === fields) return;
    last.current = fields;
    if (failing.current.length) void trigger(failing.current);
    if (!result) return;
    const next = result.apply(question);
    const nextKey = next.parts[0].calculation;
    if (nextKey && nextKey !== raw && write(next)) held.current = nextKey;
  }, [fields, question, raw, reset, result, trigger, write]);
  const changeKind = (kind: string) => {
    const numeric = kind === 'short';
    if (fields.numeric === numeric) return;
    if (numeric)
      setValue('answer', fields.choices[fields.correct]?.formula ?? '');
    else if (fields.correct >= 0)
      setValue(`choices.${fields.correct}.formula`, fields.answer);
    setValue('numeric', numeric);
  };
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {head &&
        createPortal(
          <>
            <span className="mr-2 flex items-center gap-1.5 text-fg-muted text-sm">
              <Icon name="shuffle" size={16} />
              <span className="@min-[27rem]:inline hidden">
                {m.calc_title()}
              </span>
            </span>
            <Select
              onValueChange={changeKind}
              value={fields.numeric ? 'short' : 'mcq'}
            >
              <SelectTrigger
                aria-label={m.question_ui_answer_type()}
                className="h-10 w-49 min-w-0"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value="mcq">
                  {m.question_ui_multiple_choice()}
                </SelectItem>
                <SelectItem value="short">{m.calc_numeric()}</SelectItem>
              </SelectContent>
            </Select>
          </>,
          head
        )}
      <div className="min-w-0">
        {renderText(fields.prompt, (value) => setValue('prompt', value), false)}
        <p className="t-meta mt-1 text-fg-muted">
          {m.calc_prompt_help({ example: '{w}' })}
        </p>
      </div>
      <div className="grid min-w-0 gap-3 text-sm">
        <section className="grid gap-2 border-line border-y py-3">
          <div className="flex items-center justify-between">
            <h3 className="font-semibold">{m.calc_variables()}</h3>
            <Button
              aria-label={m.calc_add()}
              className="min-w-8 @min-[27rem]:px-3 px-1.5"
              disabled={variables.fields.length >= 12}
              iconLeft="plus"
              onClick={() => variables.append(variable('', 'range', '', ''))}
              size="sm"
              type="button"
              variant="ghost-hover"
            >
              <span className="@min-[27rem]:inline hidden">{m.calc_add()}</span>
            </Button>
          </div>
          {variables.fields.map((v, i) => {
            const kind = fields.variables[i]?.kind;
            const failed = errors.variables?.[i];
            return (
              <div
                className="grid min-w-0 @min-[36rem]:grid-cols-[4rem_7.5rem_minmax(0,1fr)_auto] grid-cols-[3rem_minmax(0,1fr)_auto] items-center gap-2"
                key={v.id}
              >
                <Input
                  aria-label={m.calc_name()}
                  autoCapitalize="off"
                  autoComplete="off"
                  className="text-center font-mono"
                  maxLength={24}
                  placeholder={m.calc_name()}
                  wrapperClassName="px-1"
                  {...register(`variables.${i}.name`, {
                    // A taken name is the later row's error: each name
                    // re-checks the others (Epo 2026-12-21, "Cross-field
                    // form errors").
                    deps: variables.fields.flatMap((_, j) =>
                      j === i ? [] : [`variables.${j}.name` as const]
                    ),
                  })}
                  aria-invalid={Boolean(failed?.name)}
                />
                <Controller
                  control={control}
                  name={`variables.${i}.kind`}
                  render={({ field }) => (
                    <Select onValueChange={field.onChange} value={field.value}>
                      <SelectTrigger
                        aria-label={m.calc_kind()}
                        className="px-2.5"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="range">{m.calc_range()}</SelectItem>
                        <SelectItem value="list">{m.calc_list()}</SelectItem>
                        <SelectItem value="formula">
                          {m.calc_formula()}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                />
                <div className="@min-[36rem]:col-span-1 col-span-3 @min-[36rem]:row-start-auto row-start-2 min-w-0">
                  {kind === 'range' ? (
                    <div className="grid grid-cols-3 gap-2">
                      {(['start', 'end', 'step'] as const).map((key, j) => {
                        const label = [
                          m.calc_from(),
                          m.calc_to(),
                          m.calc_step(),
                        ][j];
                        return (
                          <Input
                            aria-invalid={Boolean(failed?.[key])}
                            aria-label={label}
                            inputMode="decimal"
                            key={key}
                            startText={label}
                            wrapperClassName="gap-2 px-2.5 [&>span]:text-xs"
                            {...register(`variables.${i}.${key}`, {
                              // A range's error names From and To: each of
                              // the row's numbers re-checks the others.
                              deps: RANGE_FIELDS.filter((k) => k !== key).map(
                                (k) => `variables.${i}.${k}` as const
                              ),
                            })}
                          />
                        );
                      })}
                    </div>
                  ) : kind === 'list' ? (
                    <Input
                      aria-invalid={Boolean(failed?.values)}
                      aria-label={m.calc_list_hint()}
                      placeholder={m.calc_list_hint()}
                      {...register(`variables.${i}.values`)}
                    />
                  ) : (
                    <Controller
                      control={control}
                      name={`variables.${i}.expression`}
                      render={({ field }) => (
                        <FormulaInput
                          label={m.calc_formula()}
                          names={names.slice(0, i)}
                          onChange={field.onChange}
                          value={field.value}
                        />
                      )}
                    />
                  )}
                </div>
                <ToolbarButton
                  disabled={variables.fields.length <= 1}
                  label={m.action_remove()}
                  onClick={() => variables.remove(i)}
                >
                  <Icon name="x" />
                </ToolbarButton>
                <InputError
                  className="col-span-full"
                  errors={[
                    failed?.name,
                    failed?.start,
                    failed?.end,
                    failed?.step,
                    failed?.values,
                  ].filter(Boolean)}
                />
              </div>
            );
          })}
        </section>
        {fields.numeric ? (
          <div className="grid gap-2">
            <span>{m.question_ui_correct_answer()}</span>
            <Controller
              control={control}
              name="answer"
              render={({ field }) => (
                <FormulaInput
                  label={m.question_ui_correct_answer()}
                  names={names}
                  onChange={field.onChange}
                  value={field.value}
                />
              )}
            />
            <div className="grid grid-cols-[1fr_auto_auto] items-center gap-2">
              <Input
                aria-invalid={Boolean(errors.tolerance)}
                aria-label={m.calc_tolerance()}
                inputMode="decimal"
                startText="±"
                wrapperClassName="px-2"
                {...register('tolerance')}
              />
              {[false, true].map((percent) => (
                <Button
                  aria-pressed={fields.percent === percent}
                  key={String(percent)}
                  onClick={() => setValue('percent', percent)}
                  size="sm"
                  type="button"
                  variant={fields.percent === percent ? 'dark' : 'outline'}
                >
                  {percent ? m.calc_percent() : m.calc_absolute()}
                </Button>
              ))}
            </div>
            <InputError errors={[errors.tolerance]} />
          </div>
        ) : (
          <fieldset className="grid min-w-0 gap-2">
            <legend className="sr-only">{m.calc_options()}</legend>
            <div className="flex items-center justify-between">
              <h3 className="font-semibold">{m.calc_pick()}</h3>
              <Button
                aria-label={m.calc_option()}
                className="min-w-8 @min-[27rem]:px-3 px-1.5"
                disabled={choices.fields.length >= 6}
                iconLeft="plus"
                onClick={() => choices.append({ formula: '' })}
                size="sm"
                type="button"
                variant="ghost-hover"
              >
                <span className="@min-[27rem]:inline hidden">
                  {m.calc_option()}
                </span>
              </Button>
            </div>
            {choices.fields.map((option, i) => {
              const letter = String.fromCharCode(65 + i);
              return (
                <div
                  className="grid @min-[36rem]:grid-cols-[4rem_minmax(0,1fr)_auto] grid-cols-[3rem_minmax(0,1fr)_auto] items-center gap-2"
                  key={option.id}
                >
                  <label className="flex h-8 cursor-pointer items-center justify-center gap-2 rounded has-focus-visible:ring-2">
                    <input
                      aria-label={m.calc_correct({ letter })}
                      checked={fields.correct === i}
                      className="sr-only"
                      name="correctOption"
                      onChange={() => setValue('correct', i)}
                      type="radio"
                    />
                    <ChoiceMarker
                      checked={fields.correct === i}
                      multiple={false}
                    />
                    {letter}
                  </label>
                  <Controller
                    control={control}
                    name={`choices.${i}.formula`}
                    render={({ field }) => (
                      <FormulaInput
                        label={m.calc_input({ letter })}
                        names={names}
                        onChange={field.onChange}
                        value={field.value}
                      />
                    )}
                  />
                  <ToolbarButton
                    disabled={choices.fields.length <= 2}
                    label={m.action_remove()}
                    onClick={() => {
                      if (fields.correct === i) setValue('correct', -1);
                      else if (fields.correct > i)
                        setValue('correct', fields.correct - 1);
                      choices.remove(i);
                    }}
                  >
                    <Icon name="x" />
                  </ToolbarButton>
                </div>
              );
            })}
          </fieldset>
        )}
        <div className="grid min-w-0 gap-0.5">
          <span className="font-semibold">
            {m.question_ui_worked_solution()}
          </span>
          {renderText(
            fields.solution,
            (value) => setValue('solution', value),
            true
          )}
        </div>
      </div>
      {result && row ? (
        <div className="grid min-w-0 gap-2 rounded-card bg-surface-hover-bg/60 p-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">
              {m.calc_total({ current: (index % count) + 1, total: count })}
            </span>
            <span className="t-meta text-fg-muted" title={m.calc_skip()}>
              {m.calc_count({ count, skipped: result.total - count })}
            </span>
            <Button
              aria-label={m.calc_next()}
              className="ml-auto min-w-8 @min-[27rem]:px-3 px-1.5"
              iconLeft="shuffle"
              onClick={() => select((index + 1) % count)}
              size="sm"
              type="button"
              variant="outline"
            >
              <span className="@min-[27rem]:inline hidden">
                {m.calc_next()}
              </span>
            </Button>
          </div>
          <TextView marks text={row.prompt} />
          {answer?.type === 'mcq' && (
            <ul className="@min-[27rem]:flex grid grid-cols-2 flex-wrap gap-x-5 gap-y-1">
              {answer.options.map((value, i) => {
                const correct = answer.correct.includes(i);
                return (
                  <li
                    className={cn(
                      'flex items-center gap-1.5',
                      correct
                        ? 'font-semibold text-tint-success-fg'
                        : 'text-fg-muted'
                    )}
                    key={i}
                  >
                    <ChoiceMarker checked={correct} multiple={false} />
                    {correct && (
                      <span className="sr-only">
                        {m.question_ui_correct_answer()}
                      </span>
                    )}
                    <span>{String.fromCharCode(65 + i)}.</span>
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {value}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          {answer?.type === 'short' && (
            <p className="font-medium text-tint-success-fg">
              {answer.accepted[0]} ± {Number(answer.tolerance?.toFixed(9))}
            </p>
          )}
          {row.solution && (
            <div className="text-fg-muted">
              <TextView marks text={row.solution} />
            </div>
          )}
        </div>
      ) : (
        <p className="text-sm text-tint-error-fg" role="alert">
          {m.calc_invalid()}
        </p>
      )}
    </div>
  );
}
