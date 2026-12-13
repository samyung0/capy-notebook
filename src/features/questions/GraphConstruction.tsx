import { useForm } from 'react-hook-form';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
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
type Draft = {
  kind: string;
  start: string;
  end: string;
  from: string;
  first: string;
  second: string;
};

function draft(mark: Source): Partial<Draft> {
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
    const ratio = graphRatio.safeParse([Number(first), Number(second)]);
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
  const { register, setValue, watch } = useForm<Draft>({
    defaultValues: draft(mark),
  });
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
            <Input
              {...register('first')}
              aria-label={m.graph_construct_first()}
              inputMode="decimal"
              placeholder={m.graph_construct_first()}
            />
            <Input
              {...register('second')}
              aria-label={m.graph_construct_second()}
              inputMode="decimal"
              placeholder={m.graph_construct_second()}
            />
          </div>
          <p className="text-fg-muted text-xs">{m.graph_construct_ratio()}</p>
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
