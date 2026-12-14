import { zodResolver } from '@hookform/resolvers/zod';
import { useId } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { Button } from '@/components/ui/Button';
import { Input, InputError } from '@/components/ui/Input';
import { PopoverClose } from '@/components/ui/Popover';
import type { ConstructionRule, GraphElement } from '@/features/graph/model';
import type { GraphTools } from '@/features/graph/tools';
import { m } from '@/i18n';
import { SelectField } from './editorFields';
import { graphRatio } from './validation';

type Source = Extract<
  GraphElement,
  { type: 'point' | 'segment' | 'line' | 'angle' }
>;
const ratioOf = (first?: string, second?: string) =>
  graphRatio.safeParse([Number(first), Number(second)]);

const RATIO_PARTS = ['first', 'second'] as const;

/** Only a ratio is typed. Each part gets its own field error from the
 * shared rule. */
export const constructionDraft = z
  .object({
    end: z.string().optional(),
    first: z.string().optional(),
    from: z.string().optional(),
    kind: z.string().optional(),
    second: z.string().optional(),
    start: z.string().optional(),
  })
  .superRefine(({ kind, first, second }, ctx) => {
    if (kind !== 'divide') return;
    for (const { path } of ratioOf(first, second).error?.issues ?? [])
      ctx.addIssue({
        code: 'custom',
        message: m.graph_construct_ratio_error(),
        path: [RATIO_PARTS[Number(path[0])]],
      });
  });
type Draft = z.input<typeof constructionDraft>;

function draft(mark: Source): Draft {
  if (mark.type === 'point') return { start: mark.id };
  if (mark.type === 'angle')
    return {
      end: mark.points[2],
      from: mark.points[1],
      kind: 'bisector',
      start: mark.points[0],
    };
  return { end: mark.points[1], start: mark.points[0] };
}

function ruleFor({
  kind,
  start,
  end,
  from,
  first,
  second,
}: Draft): ConstructionRule | null {
  if (!start || !end) return null;
  const of: [string, string] = [start, end];
  if (kind === 'divide') {
    const ratio = ratioOf(first, second);
    return ratio.success ? { kind, of, ratio: ratio.data } : null;
  }
  if (
    from &&
    (kind === 'parallel' ||
      kind === 'perpendicular' ||
      kind === 'foot' ||
      kind === 'bisector')
  )
    return { from, kind, of };
  return null;
}

/** A chosen side supplies both endpoints. On an angle they are the two
 * points opposite its vertex. No position or measured result is typed. */
export function GraphConstruction({
  elements,
  mark,
  canConstruct,
  onConstruct,
}: {
  elements: GraphElement[];
  mark: Source;
  canConstruct: GraphTools['canConstruct'];
  onConstruct: GraphTools['construct'];
}) {
  const { register, setValue, watch, formState } = useForm({
    defaultValues: draft(mark),
    mode: 'onChange',
    resolver: zodResolver(constructionDraft),
  });
  const { errors } = formState;
  const errorId = useId();
  const fields = watch();
  const { kind } = fields;
  const rule = ruleFor(fields);
  const valid = rule && canConstruct(rule);
  const options = elements.flatMap((point, index) =>
    point.type === 'point' && !point.hidden
      ? [
          {
            label: point.name || m.graph_construct_point({ number: index + 1 }),
            value: point.id,
          },
        ]
      : []
  );
  const point = (name: 'start' | 'end' | 'from', label: string) => (
    <SelectField
      label={label}
      onChange={(id) => setValue(name, id)}
      options={options}
      value={fields[name] ?? ''}
    />
  );
  return (
    <div className="flex flex-col gap-2">
      <SelectField
        label={m.graph_construct_operation()}
        onChange={(op) => setValue('kind', op)}
        options={[
          { label: m.graph_construct_parallel(), value: 'parallel' },
          { label: m.graph_construct_perpendicular(), value: 'perpendicular' },
          { label: m.graph_construct_foot(), value: 'foot' },
          { label: m.graph_construct_bisector(), value: 'bisector' },
          { label: m.graph_construct_divide(), value: 'divide' },
        ]}
        value={kind ?? ''}
      />
      <div className="grid grid-cols-2 gap-2">
        {point('start', m.graph_construct_start())}
        {point('end', m.graph_construct_end())}
      </div>
      {kind === 'divide' ? (
        <>
          <div className="grid grid-cols-2 gap-2">
            {RATIO_PARTS.map((part) => (
              <Input
                {...register(part)}
                aria-describedby={errors[part] ? errorId : undefined}
                aria-invalid={Boolean(errors[part])}
                aria-label={
                  part === 'first'
                    ? m.graph_construct_first()
                    : m.graph_construct_second()
                }
                inputMode="decimal"
                key={part}
              />
            ))}
          </div>
          <InputError errors={[errors.first, errors.second]} id={errorId} />
        </>
      ) : (
        kind &&
        point(
          'from',
          kind === 'bisector'
            ? m.graph_construct_vertex()
            : kind === 'foot'
              ? m.graph_construct_source()
              : m.graph_construct_through()
        )
      )}
      {rule && !valid && (
        <p className="text-fg-muted text-xs" role="alert">
          {m.graph_construct_invalid()}
        </p>
      )}
      <PopoverClose asChild>
        <Button
          disabled={!valid}
          onClick={(event) => {
            if (!rule || !onConstruct(rule)) event.preventDefault();
          }}
          type="button"
        >
          {m.graph_construct_added()}
        </Button>
      </PopoverClose>
    </div>
  );
}
