import { useEffect, useId, useRef, useState } from 'react';
import { type FieldPathByValue, useFieldArray, useForm } from 'react-hook-form';
import { BOARD_CATALOG } from '@/api/board.generated';
import { Button } from '@/components/ui/Button';
import { SimpleDialog } from '@/components/ui/Dialog';
import { FormAlert } from '@/components/ui/FormAlert';
import { IconButton } from '@/components/ui/IconButton';
import { Input, InputError } from '@/components/ui/Input';
import { m } from '@/i18n';
import { useTheme } from '@/theme/theme';
import { PAPER } from './boardData';
import {
  type ExamAxis,
  type Statistics,
  type StatisticsKind,
  statisticsName,
  statisticsSchema,
} from './statisticsData';
import { drawStatistics } from './statisticsPaint';

const { STATS_BINS_MAX, STATS_ROWS_MAX } = BOARD_CATALOG.limits;

// Keep an upper edge and its count in one removable row. Empty numeric
// fields stay empty until entered, including when the intended value is 0.
type AxisDraft = Record<keyof ExamAxis, string>;
type Draft = {
  x: AxisDraft;
  y: AxisDraft;
  values: string[];
  first: string;
  bins: { edge: string; frequency: string }[];
  xLabel: string;
  yLabel: string;
  rows: { stem: string; leaves: string }[];
  key: string;
};
const emptyBin = () => ({ edge: '', frequency: '' });
const emptyRow = () => ({ leaves: '', stem: '' });

function axisDraft(axis?: ExamAxis): AxisDraft {
  return axis
    ? {
        divisions: String(axis.divisions),
        label: axis.label,
        max: String(axis.max),
        min: String(axis.min),
        step: String(axis.step),
      }
    : { divisions: '', label: '', max: '', min: '', step: '' };
}

function draftOf(initial: Statistics | StatisticsKind): Partial<Draft> {
  if (typeof initial === 'string') {
    if (initial === 'examGrid') return { x: axisDraft(), y: axisDraft() };
    if (initial === 'box') return { values: ['', '', '', '', ''] };
    if (initial !== 'stemLeaf')
      return {
        bins:
          initial === 'frequencyPolygon'
            ? [emptyBin(), emptyBin()]
            : [emptyBin()],
        first: '',
        xLabel: '',
        yLabel: '',
      };
    return { key: '', rows: [emptyRow()] };
  }
  switch (initial.kind) {
    case 'examGrid':
      return { x: axisDraft(initial.x), y: axisDraft(initial.y) };
    case 'box':
      return { values: initial.values.map(String) };
    case 'frequencyPolygon':
    case 'cumulativeFrequency':
    case 'histogram':
      return {
        bins: initial.frequencies.map((count, i) => ({
          edge: String(initial.edges[i + 1]),
          frequency: String(count),
        })),
        first: String(initial.edges[0]),
        xLabel: initial.xLabel,
        yLabel: initial.yLabel,
      };
    case 'stemLeaf':
      return { key: initial.key, rows: initial.rows };
  }
}

const numeric = (text: string) => (text ? Number(text) : Number.NaN);

function axisOf({ min, max, step, divisions, label }: AxisDraft) {
  return {
    divisions: numeric(divisions),
    label,
    max: numeric(max),
    min: numeric(min),
    step: numeric(step),
  };
}

/** Preview and submission use the same strict check as a saved board. */
function checked(kind: StatisticsKind, draft: Draft) {
  switch (kind) {
    case 'examGrid':
      return statisticsSchema.safeParse({
        kind,
        x: axisOf(draft.x),
        y: axisOf(draft.y),
      });
    case 'box':
      return statisticsSchema.safeParse({
        kind,
        values: draft.values.map(numeric),
      });
    case 'frequencyPolygon':
    case 'cumulativeFrequency':
    case 'histogram':
      return statisticsSchema.safeParse({
        edges: [
          numeric(draft.first),
          ...draft.bins.map((bin) => numeric(bin.edge)),
        ],
        frequencies: draft.bins.map((bin) => numeric(bin.frequency)),
        kind,
        xLabel: draft.xLabel,
        yLabel: draft.yLabel,
      });
    case 'stemLeaf':
      return statisticsSchema.safeParse({
        key: draft.key,
        kind,
        rows: draft.rows,
      });
  }
}

function Preview({ data }: { data: Statistics | undefined }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { isDark } = useTheme();
  useEffect(() => {
    const ctx = canvas.current?.getContext('2d');
    if (!(ctx && data)) return;
    ctx.setTransform(2, 0, 0, 2, 0, 0);
    ctx.clearRect(0, 0, 600, 360);
    drawStatistics(
      ctx,
      { h: 360, w: 600, x: 0, y: 0 },
      data,
      PAPER[isDark ? 'dark' : 'light']
    );
  }, [data, isDark]);
  return (
    <div className="mx-auto grid aspect-5/3 w-full max-w-96 place-items-center overflow-hidden rounded-card border border-line bg-surface md:sticky md:top-0 md:order-last md:max-w-none">
      {data ? (
        <canvas
          aria-label={m.drawing_board_stats_preview()}
          className="block w-full"
          height={720}
          ref={canvas}
          role="img"
          width={1200}
        />
      ) : (
        <p className="max-w-56 px-2 text-center text-fg-muted text-sm">
          {m.drawing_board_stats_waiting()}
        </p>
      )}
    </div>
  );
}

type Field = FieldPathByValue<Draft, string>;

/** Parallel edges and frequencies map back to one input per cell. */
function fieldOf(path: PropertyKey[]): Field | undefined {
  const [key, i] = path;
  if (key === 'edges' && typeof i === 'number')
    return i === 0 ? 'first' : `bins.${i - 1}.edge`;
  if (key === 'frequencies' && typeof i === 'number')
    return `bins.${i}.frequency`;
  if (
    key === 'x' ||
    key === 'y' ||
    key === 'values' ||
    key === 'rows' ||
    key === 'key' ||
    key === 'xLabel' ||
    key === 'yLabel'
  )
    return path.join('.') as Field;
}

export function StatisticsEditor({
  initial,
  onSave,
  onCancel,
}: {
  initial: StatisticsKind | Statistics;
  onSave: (data: Statistics) => boolean;
  onCancel: () => void;
}) {
  const kind = typeof initial === 'string' ? initial : initial.kind;
  const {
    register,
    control,
    watch,
    handleSubmit,
    formState,
    getFieldState,
    getValues,
  } = useForm<Draft>({ defaultValues: draftOf(initial) });
  const { isSubmitting } = formState;
  const bins = useFieldArray({ control, name: 'bins' });
  const rows = useFieldArray({ control, name: 'rows' });
  const [stale, setStale] = useState(false);
  const errorsId = useId();
  const fieldId = (name: Field) => errorsId + '-' + name;
  const result = checked(kind, watch());
  const invalid = new Set<Field>();
  const messages = new Set<string>();
  for (const issue of result.error?.issues ?? []) {
    const field = fieldOf(issue.path);
    if (field) {
      const { isTouched } = getFieldState(field, formState);
      if (!isTouched && !getValues(field)) continue;
      invalid.add(field);
    }
    messages.add(issue.message);
  }
  const submit = handleSubmit((draft) => {
    const valid = checked(kind, draft);
    if (valid.success && !onSave(valid.data)) setStale(true);
  });
  const input = (name: Field, label: string, placeholder?: string) => {
    const number =
      (kind === 'examGrid' && !name.endsWith('.label')) ||
      kind === 'box' ||
      name === 'first' ||
      name.startsWith('bins.');
    return (
      <Input
        {...register(name)}
        aria-describedby={invalid.has(name) ? errorsId : undefined}
        aria-invalid={invalid.has(name)}
        aria-label={label}
        id={fieldId(name)}
        placeholder={placeholder}
        size="sm"
        step={number ? 'any' : undefined}
        type={number ? 'number' : 'text'}
        wrapperClassName="h-9 min-w-0"
      />
    );
  };
  const entry = (field: string, i: number) =>
    m.drawing_board_stats_entry({ field, number: i + 1 });
  const grouped =
    kind === 'histogram' ||
    kind === 'frequencyPolygon' ||
    kind === 'cumulativeFrequency';
  const axisHint =
    kind === 'frequencyPolygon'
      ? m.drawing_board_stats_frequency()
      : kind === 'cumulativeFrequency'
        ? m.drawing_board_stats_cumulative()
        : m.drawing_board_stats_density();
  const hint =
    kind === 'frequencyPolygon'
      ? m.drawing_board_stats_polygon_hint()
      : kind === 'cumulativeFrequency'
        ? m.drawing_board_stats_curve_hint()
        : kind === 'histogram'
          ? m.drawing_board_stats_histogram_hint()
          : m.drawing_board_stats_stem_hint();
  const list = grouped ? bins : rows;
  const cap = grouped ? STATS_BINS_MAX : STATS_ROWS_MAX;
  const left = grouped
    ? m.drawing_board_stats_edge()
    : m.drawing_board_stats_stem();
  const right = grouped
    ? m.drawing_board_stats_frequency()
    : m.drawing_board_stats_leaves();
  return (
    <SimpleDialog
      action={
        <Button
          disabled={!result.success || isSubmitting || stale}
          size="md"
          type="submit"
          variant="accent"
        >
          {m.action_save()}
        </Button>
      }
      compactFooter
      onClose={onCancel}
      onSubmit={(event) => {
        event.stopPropagation();
        return submit(event);
      }}
      open
      title={statisticsName(kind)}
      width={940}
    >
      <div className="grid min-w-0 items-start gap-4 md:grid-cols-[minmax(0,4fr)_minmax(0,5fr)] md:gap-6">
        <Preview data={result.data} />
        <div className="flex min-w-0 flex-col gap-3">
          {kind === 'examGrid' ? (
            <>
              <div className="grid grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_minmax(0,1fr)] items-center gap-2">
                <span />
                <span className="t-label">{m.question_ui_x_axis()}</span>
                <span className="t-label">{m.question_ui_y_axis()}</span>
                {(
                  [
                    ['label', m.drawing_board_exam_label()],
                    ['min', m.drawing_board_stats_minimum()],
                    ['max', m.drawing_board_stats_maximum()],
                    ['step', m.drawing_board_exam_step()],
                    ['divisions', m.drawing_board_exam_divisions()],
                  ] as const
                ).map(([key, field]) => (
                  <div className="contents" key={key}>
                    <span className="t-label">{field}</span>
                    {input(
                      `x.${key}`,
                      m.drawing_board_exam_field({
                        axis: m.question_ui_x_axis(),
                        field,
                      })
                    )}
                    {input(
                      `y.${key}`,
                      m.drawing_board_exam_field({
                        axis: m.question_ui_y_axis(),
                        field,
                      })
                    )}
                  </div>
                ))}
              </div>
              <p className="text-fg-muted text-sm">
                {m.drawing_board_exam_hint()}
              </p>
            </>
          ) : kind === 'box' ? (
            [
              m.drawing_board_stats_minimum(),
              m.drawing_board_stats_lower_quartile(),
              m.drawing_board_stats_median(),
              m.drawing_board_stats_upper_quartile(),
              m.drawing_board_stats_maximum(),
            ].map((label, i) => (
              <label
                className="grid grid-cols-2 items-center gap-2"
                htmlFor={fieldId(`values.${i}`)}
                key={label}
              >
                <span className="t-label">{label}</span>
                {input(`values.${i}`, label)}
              </label>
            ))
          ) : (
            <>
              {grouped ? (
                <div className="grid grid-cols-2 gap-2">
                  <label
                    className="flex min-w-0 flex-col gap-1"
                    htmlFor={fieldId('xLabel')}
                  >
                    <span className="t-label">{m.question_ui_x_axis()}</span>
                    {input(
                      'xLabel',
                      m.question_ui_x_axis(),
                      m.drawing_board_stats_variable()
                    )}
                  </label>
                  <label
                    className="flex min-w-0 flex-col gap-1"
                    htmlFor={fieldId('yLabel')}
                  >
                    <span className="t-label">{m.question_ui_y_axis()}</span>
                    {input('yLabel', m.question_ui_y_axis(), axisHint)}
                  </label>
                  <label
                    className="col-span-2 grid grid-cols-2 items-center gap-2"
                    htmlFor={fieldId('first')}
                  >
                    <span className="t-label">
                      {m.drawing_board_stats_interval()}
                    </span>
                    {input('first', m.drawing_board_stats_interval())}
                  </label>
                </div>
              ) : (
                <label
                  className="flex min-w-0 flex-col gap-1"
                  htmlFor={fieldId('key')}
                >
                  <span className="t-label">{m.drawing_board_stats_key()}</span>
                  {input(
                    'key',
                    m.drawing_board_stats_key(),
                    m.drawing_board_stats_key_example()
                  )}
                </label>
              )}
              <p className="text-fg-muted text-sm">{hint}</p>
              <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_36px] gap-2">
                <div className="t-label">{left}</div>
                <div className="t-label">{right}</div>
                <span />
                <div className="col-span-full grid grid-cols-subgrid gap-2 md:max-h-[clamp(10rem,100dvh-31rem,24rem)] md:overflow-y-auto">
                  {list.fields.map((row, i) => (
                    <div className="contents" key={row.id}>
                      {input(
                        grouped ? `bins.${i}.edge` : `rows.${i}.stem`,
                        entry(left, i)
                      )}
                      {input(
                        grouped ? `bins.${i}.frequency` : `rows.${i}.leaves`,
                        entry(right, i)
                      )}
                      <IconButton
                        className="size-9"
                        disabled={
                          list.fields.length ===
                          (kind === 'frequencyPolygon' ? 2 : 1)
                        }
                        icon="trash"
                        label={
                          grouped
                            ? m.drawing_board_stats_remove_bin({
                                number: i + 1,
                              })
                            : m.drawing_board_stats_remove_row({
                                number: i + 1,
                              })
                        }
                        onClick={() => list.remove(i)}
                        size="sm"
                        type="button"
                        variant="outline"
                      />
                    </div>
                  ))}
                </div>
              </div>
              <Button
                disabled={list.fields.length >= cap}
                iconLeft="plus"
                onClick={() =>
                  grouped ? bins.append(emptyBin()) : rows.append(emptyRow())
                }
                size="sm"
                type="button"
                variant="outline"
              >
                {grouped
                  ? m.drawing_board_stats_add_bin()
                  : m.drawing_board_stats_add_row()}
                <span aria-hidden className="text-fg-muted">
                  {list.fields.length}/{cap}
                </span>
              </Button>
            </>
          )}
          <InputError
            errors={[...messages].map((message) => ({ message }))}
            id={errorsId}
          />
        </div>
      </div>
      <FormAlert message={stale ? m.drawing_board_stats_stale() : null} />
    </SimpleDialog>
  );
}
