import { useEffect, useId, useRef, useState } from 'react';
import {
  Controller,
  type FieldPathByValue,
  useFieldArray,
  useForm,
} from 'react-hook-form';
import { BOARD_CATALOG } from '@/api/board.generated';
import { Button } from '@/components/ui/Button';
import { CheckRow } from '@/components/ui/Checkbox';
import { SimpleDialog } from '@/components/ui/Dialog';
import { FormAlert } from '@/components/ui/FormAlert';
import { IconButton } from '@/components/ui/IconButton';
import { Input, InputError } from '@/components/ui/Input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/Select';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { useTheme } from '@/theme/theme';
import { PAPER } from './boardData';
import {
  type ExamAxis,
  type Statistics,
  type StatisticsKind,
  schematicBox,
  standardStatistics,
  statisticsName,
} from './statisticsData';
import { drawStatistics } from './statisticsPaint';

const { STATS_BINS_MAX, STATS_ROWS_MAX } = BOARD_CATALOG.limits;

// Keep an upper edge and its count in one removable row. Empty numeric
// fields stay empty until entered, including when the intended value is 0.
type AxisDraft = Record<keyof ExamAxis, string>;
type Draft = {
  x: AxisDraft;
  y: AxisDraft;
  display: 'values' | 'grid' | 'labels' | 'shape';
  values: string[];
  axis: AxisDraft;
  positions: string[];
  labels: string[];
  axisLabel: string;
  bars: { category: string; height: string; label: string }[];
  first: string;
  bins: { edge: string; frequency: string }[];
  xLabel: string;
  yLabel: string;
  rows: { stem: string; leaves: string }[];
  key: string;
  headings: { stem: string; leaves: string };
  barWidth: 'narrow' | 'normal' | 'wide';
  borderless: boolean;
  shallowBox: boolean;
  boldBox: boolean;
  noFill: boolean;
  noCaps: boolean;
  titleAtEnd: boolean;
  denseHatch: boolean;
  darkHatch: boolean;
  thickHatch: boolean;
  straight: boolean;
};
const emptyBar = () => ({ category: '', height: '', label: '' });
const emptyFive = () => ['', '', '', '', ''];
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
  if (
    initial === 'box' ||
    (typeof initial !== 'string' && initial.kind === 'box')
  ) {
    const summary =
      initial !== 'box' && 'values' in initial ? initial : undefined;
    const schematic =
      initial !== 'box' && 'positions' in initial ? initial : undefined;
    const style = summary ?? schematic;
    return {
      axis: axisDraft(summary?.axis),
      axisLabel: schematic?.axisLabel ?? '',
      boldBox: style?.boldBox,
      display: schematic
        ? schematic.labels
          ? 'labels'
          : 'shape'
        : summary?.axis
          ? 'grid'
          : 'values',
      labels: schematic?.labels ?? emptyFive(),
      noCaps: style?.noCaps,
      noFill: style?.noFill,
      positions: schematic?.positions.map(String) ?? emptyFive(),
      shallowBox: style?.shallowBox,
      titleAtEnd: style?.titleAtEnd,
      values: summary?.values.map(String) ?? emptyFive(),
    };
  }
  if (typeof initial === 'string') {
    if (initial === 'examGrid') return { x: axisDraft(), y: axisDraft() };
    if (initial === 'examBars')
      return { bars: [emptyBar()], barWidth: 'normal', xLabel: '', yLabel: '' };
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
    return { headings: emptyRow(), key: '', rows: [emptyRow()] };
  }
  switch (initial.kind) {
    case 'examGrid':
      return { x: axisDraft(initial.x), y: axisDraft(initial.y) };
    case 'examBars':
      return {
        bars: initial.bars.map((bar) => ({
          ...bar,
          height: String(bar.height),
        })),
        barWidth: initial.barWidth ?? 'normal',
        darkHatch: initial.darkHatch,
        denseHatch: initial.denseHatch,
        thickHatch: initial.thickHatch,
        xLabel: initial.xLabel,
        yLabel: initial.yLabel,
      };
    case 'frequencyPolygon':
    case 'cumulativeFrequency':
    case 'histogram':
      return {
        bins: initial.frequencies.map((count, i) => ({
          edge: String(initial.edges[i + 1]),
          frequency: String(count),
        })),
        first: String(initial.edges[0]),
        straight: initial.straight,
        xLabel: initial.xLabel,
        yLabel: initial.yLabel,
      };
    case 'stemLeaf':
      return {
        headings: initial.headings ?? emptyRow(),
        key: initial.key ?? '',
        rows: initial.rows,
      };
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
  const frame = draft.borderless ? { borderless: true } : {};
  switch (kind) {
    case 'examGrid':
      return standardStatistics.safeParse({
        kind,
        ...frame,
        x: axisOf(draft.x),
        y: axisOf(draft.y),
      });
    case 'box': {
      const style = {
        ...frame,
        ...(draft.shallowBox && { shallowBox: true }),
        ...(draft.boldBox && { boldBox: true }),
        ...(draft.noFill && { noFill: true }),
        ...(draft.noCaps && { noCaps: true }),
        ...((draft.display === 'grid' || draft.display === 'labels') &&
          draft.titleAtEnd && { titleAtEnd: true }),
      };
      if (draft.display === 'shape' || draft.display === 'labels') {
        return schematicBox.safeParse({
          kind,
          ...style,
          positions: draft.positions.map(numeric),
          ...(draft.display === 'labels' && {
            labels: draft.labels,
            ...(draft.axisLabel && { axisLabel: draft.axisLabel }),
          }),
        });
      }
      return standardStatistics.safeParse({
        kind,
        ...style,
        values: draft.values.map(numeric),
        ...(draft.display === 'grid' && { axis: axisOf(draft.axis) }),
      });
    }
    case 'examBars':
      return standardStatistics.safeParse({
        ...frame,
        ...(draft.barWidth !== 'normal' && { barWidth: draft.barWidth }),
        ...(draft.darkHatch && { darkHatch: true }),
        ...(draft.denseHatch && { denseHatch: true }),
        ...(draft.thickHatch && { thickHatch: true }),
        bars: draft.bars.map((bar) => ({
          ...bar,
          height: numeric(bar.height),
        })),
        kind,
        xLabel: draft.xLabel,
        yLabel: draft.yLabel,
      });
    case 'frequencyPolygon':
    case 'cumulativeFrequency':
    case 'histogram':
      return standardStatistics.safeParse({
        ...frame,
        ...(draft.straight && { straight: true }),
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
      return standardStatistics.safeParse({
        ...frame,
        ...(draft.key && { key: draft.key }),
        ...((draft.headings.stem || draft.headings.leaves) && {
          headings: draft.headings,
        }),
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
    <div className="mx-auto grid aspect-5/3 w-full max-w-96 place-items-center overflow-hidden rounded-card border border-line bg-surface md:max-w-none">
      {data && (
        <canvas
          aria-label={m.drawing_board_stats_preview()}
          className="block w-full"
          height={720}
          ref={canvas}
          role="img"
          width={1200}
        />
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
    key === 'axis' ||
    key === 'axisLabel' ||
    key === 'values' ||
    key === 'positions' ||
    key === 'labels' ||
    key === 'bars' ||
    key === 'rows' ||
    key === 'key' ||
    key === 'headings' ||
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
  /** False when the diagram changed or was removed while the dialog was open. */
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
  } = useForm<Draft>({
    defaultValues: {
      ...draftOf(initial),
      borderless: typeof initial !== 'string' && initial.borderless,
    },
  });
  const { isSubmitting } = formState;
  const bars = useFieldArray({ control, name: 'bars' });
  const bins = useFieldArray({ control, name: 'bins' });
  const rows = useFieldArray({ control, name: 'rows' });
  const [stale, setStale] = useState(false);
  const errorsId = useId();
  const fieldId = (name: Field) => errorsId + '-' + name;
  const draft = watch();
  const result = checked(kind, draft);
  const { display } = draft;
  const schematic = display === 'labels' || display === 'shape';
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
  const input = (name: Field, label: string) => {
    const number =
      ((kind === 'examGrid' || name.startsWith('axis.')) &&
        !name.endsWith('.label')) ||
      name.startsWith('values.') ||
      name.startsWith('positions.') ||
      name.endsWith('.height') ||
      name === 'first' ||
      name.startsWith('bins.');
    return (
      <Input
        {...register(name)}
        aria-describedby={invalid.has(name) ? errorsId : undefined}
        aria-invalid={invalid.has(name)}
        aria-label={label}
        id={fieldId(name)}
        key={name}
        size="sm"
        step={number ? 'any' : undefined}
        type={number ? 'number' : 'text'}
        wrapperClassName="h-9 min-w-0"
      />
    );
  };
  const flag = (name: FieldPathByValue<Draft, boolean>, label: string) => (
    <Controller
      control={control}
      name={name}
      render={({ field }) => (
        <CheckRow
          boxClassName="mt-0"
          checked={!!field.value}
          className="items-center gap-2 border-0 py-2 text-sm"
          onChange={field.onChange}
        >
          {label}
        </CheckRow>
      )}
    />
  );
  const entry = (field: string, i: number) =>
    m.drawing_board_stats_entry({ field, number: i + 1 });
  const named = (axis: string, field: string) =>
    m.drawing_board_exam_field({ axis, field });
  const axes = [
    ['label', m.drawing_board_exam_label()],
    ['min', m.drawing_board_stats_minimum()],
    ['max', m.drawing_board_stats_maximum()],
    ['step', m.drawing_board_exam_step()],
    ['divisions', m.drawing_board_exam_divisions()],
  ] as const;
  const grouped =
    kind === 'histogram' ||
    kind === 'frequencyPolygon' ||
    kind === 'cumulativeFrequency';
  const examBars = kind === 'examBars';
  const list = grouped ? bins : examBars ? bars : rows;
  const cap = grouped || examBars ? STATS_BINS_MAX : STATS_ROWS_MAX;
  const columns: [string, (index: number) => Field][] = examBars
    ? [
        [m.drawing_board_exam_category(), (i) => `bars.${i}.category`],
        [m.drawing_board_exam_height(), (i) => `bars.${i}.height`],
        [m.drawing_board_exam_label(), (i) => `bars.${i}.label`],
      ]
    : grouped
      ? [
          [m.drawing_board_stats_edge(), (i) => `bins.${i}.edge`],
          [m.drawing_board_stats_frequency(), (i) => `bins.${i}.frequency`],
        ]
      : [
          [m.drawing_board_stats_stem(), (i) => `rows.${i}.stem`],
          [m.drawing_board_stats_leaves(), (i) => `rows.${i}.leaves`],
        ];
  const add = examBars
    ? m.drawing_board_exam_add_bar
    : grouped
      ? m.drawing_board_stats_add_bin
      : m.drawing_board_stats_add_row;
  const remove = examBars
    ? m.drawing_board_exam_remove_bar
    : grouped
      ? m.drawing_board_stats_remove_bin
      : m.drawing_board_stats_remove_row;
  const append = () => {
    if (examBars) bars.append(emptyBar());
    else if (grouped) bins.append(emptyBin());
    else rows.append(emptyRow());
  };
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
      title={statisticsName(kind, draft.straight)}
      width={940}
    >
      <div className="grid min-w-0 items-start gap-4 md:grid-cols-[minmax(0,4fr)_minmax(0,5fr)] md:gap-6">
        <div className="contents md:sticky md:top-0 md:order-last md:flex md:flex-col md:gap-3">
          <Preview data={result.data} />
          <div className="order-last flex min-w-0 flex-col gap-3">
            {examBars && (
              <div className="grid grid-cols-2 items-center gap-2">
                <span className="t-label">
                  {m.drawing_board_stats_bar_width()}
                </span>
                <Controller
                  control={control}
                  name="barWidth"
                  render={({ field }) => (
                    <Select onValueChange={field.onChange} value={field.value}>
                      <SelectTrigger
                        aria-label={m.drawing_board_stats_bar_width()}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="narrow">
                          {m.drawing_board_stats_bar_narrow()}
                        </SelectItem>
                        <SelectItem value="normal">
                          {m.drawing_board_stats_bar_normal()}
                        </SelectItem>
                        <SelectItem value="wide">
                          {m.drawing_board_stats_bar_wide()}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                />
              </div>
            )}
            <div className="grid grid-cols-2 gap-x-2 border-divider border-t pt-1">
              {flag('borderless', m.drawing_board_borderless())}
              {kind === 'cumulativeFrequency' &&
                flag('straight', m.drawing_board_stats_straight())}
              {examBars && (
                <>
                  {flag('denseHatch', m.drawing_board_dense_hatch())}
                  {flag('darkHatch', m.drawing_board_dark_hatch())}
                  {flag('thickHatch', m.drawing_board_thick_hatch())}
                </>
              )}
              {kind === 'box' && (
                <>
                  {flag('shallowBox', m.drawing_board_stats_shallow())}
                  {flag('boldBox', m.drawing_board_stats_bold())}
                  {flag('noFill', m.drawing_board_stats_no_fill())}
                  {flag('noCaps', m.drawing_board_stats_no_caps())}
                  {(display === 'grid' || display === 'labels') &&
                    flag('titleAtEnd', m.drawing_board_stats_end_title())}
                </>
              )}
            </div>
          </div>
        </div>
        <div className="flex min-w-0 flex-col gap-3">
          {kind === 'examGrid' ? (
            <div className="grid grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_minmax(0,1fr)] items-center gap-2">
              <span />
              <span className="t-label">{m.question_ui_x_axis()}</span>
              <span className="t-label">{m.question_ui_y_axis()}</span>
              {axes.map(([key, field]) => (
                <div className="contents" key={key}>
                  <span className="t-label">{field}</span>
                  {input(`x.${key}`, named(m.question_ui_x_axis(), field))}
                  {input(`y.${key}`, named(m.question_ui_y_axis(), field))}
                </div>
              ))}
            </div>
          ) : kind === 'box' ? (
            <>
              <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-3">
                <span className="t-label">
                  {m.drawing_board_exam_display()}
                </span>
                <Controller
                  control={control}
                  name="display"
                  render={({ field }) => (
                    <Select onValueChange={field.onChange} value={field.value}>
                      <SelectTrigger
                        aria-label={m.drawing_board_exam_display()}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="values">
                          {m.drawing_board_exam_values()}
                        </SelectItem>
                        <SelectItem value="grid">
                          {m.drawing_board_exam_scale()}
                        </SelectItem>
                        <SelectItem value="labels">
                          {m.drawing_board_exam_custom()}
                        </SelectItem>
                        <SelectItem value="shape">
                          {m.drawing_board_exam_shape()}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                />
              </div>
              <div
                className={cn(
                  'grid grid-cols-2 items-center gap-2',
                  display === 'labels' &&
                    'grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_minmax(0,1fr)]'
                )}
              >
                {schematic && (
                  <>
                    <span />
                    <span className="t-label">
                      {m.drawing_board_exam_position()}
                    </span>
                    {display === 'labels' && (
                      <span className="t-label">
                        {m.drawing_board_exam_label()}
                      </span>
                    )}
                  </>
                )}
                {[
                  m.drawing_board_stats_minimum(),
                  m.drawing_board_stats_lower_quartile(),
                  m.drawing_board_stats_median(),
                  m.drawing_board_stats_upper_quartile(),
                  m.drawing_board_stats_maximum(),
                ].map((label, i) => (
                  <div className="contents" key={label}>
                    <label
                      className="t-label"
                      htmlFor={fieldId(
                        schematic ? `positions.${i}` : `values.${i}`
                      )}
                    >
                      {label}
                    </label>
                    {schematic
                      ? input(
                          `positions.${i}`,
                          named(label, m.drawing_board_exam_position())
                        )
                      : input(`values.${i}`, label)}
                    {display === 'labels' &&
                      input(
                        `labels.${i}`,
                        named(label, m.drawing_board_exam_label())
                      )}
                  </div>
                ))}
              </div>
              {display === 'labels' && (
                <label
                  className="grid grid-cols-2 items-center gap-2"
                  htmlFor={fieldId('axisLabel')}
                >
                  <span className="t-label">{m.question_ui_x_axis()}</span>
                  {input('axisLabel', m.question_ui_x_axis())}
                </label>
              )}
              {display === 'grid' && (
                <>
                  <p className="text-fg-muted text-sm">
                    {m.drawing_board_exam_scale_hint()}
                  </p>
                  <div className="grid grid-cols-2 items-center gap-2">
                    {axes.map(([key, field]) => {
                      const title = named(m.question_ui_x_axis(), field);
                      return (
                        <div className="contents" key={key}>
                          <label
                            className="t-label"
                            htmlFor={fieldId(`axis.${key}`)}
                          >
                            {title}
                          </label>
                          {input(`axis.${key}`, title)}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </>
          ) : (
            <>
              {grouped || examBars ? (
                <div className="grid grid-cols-2 gap-2">
                  <label
                    className="flex min-w-0 flex-col gap-1"
                    htmlFor={fieldId('xLabel')}
                  >
                    <span className="t-label">{m.question_ui_x_axis()}</span>
                    {input('xLabel', m.question_ui_x_axis())}
                  </label>
                  <label
                    className="flex min-w-0 flex-col gap-1"
                    htmlFor={fieldId('yLabel')}
                  >
                    <span className="t-label">{m.question_ui_y_axis()}</span>
                    {input('yLabel', m.question_ui_y_axis())}
                  </label>
                  {grouped && (
                    <label
                      className="col-span-2 grid grid-cols-2 items-center gap-2"
                      htmlFor={fieldId('first')}
                    >
                      <span className="t-label">
                        {m.drawing_board_stats_interval()}
                      </span>
                      {input('first', m.drawing_board_stats_interval())}
                    </label>
                  )}
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <label
                      className="flex min-w-0 flex-col gap-1"
                      htmlFor={fieldId('headings.stem')}
                    >
                      <span className="t-label">
                        {m.drawing_board_stats_stem_heading()}
                      </span>
                      {input(
                        'headings.stem',
                        m.drawing_board_stats_stem_heading()
                      )}
                    </label>
                    <label
                      className="flex min-w-0 flex-col gap-1"
                      htmlFor={fieldId('headings.leaves')}
                    >
                      <span className="t-label">
                        {m.drawing_board_stats_leaf_heading()}
                      </span>
                      {input(
                        'headings.leaves',
                        m.drawing_board_stats_leaf_heading()
                      )}
                    </label>
                  </div>
                  <label
                    className="flex min-w-0 flex-col gap-1"
                    htmlFor={fieldId('key')}
                  >
                    <span className="t-label">
                      {m.drawing_board_stats_key()}
                    </span>
                    {input('key', m.drawing_board_stats_key())}
                  </label>
                </>
              )}
              <div
                className={cn(
                  'grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_36px] gap-2',
                  examBars && 'grid-cols-[repeat(3,minmax(0,1fr))_36px]'
                )}
              >
                {columns.map(([label]) => (
                  <div className="t-label" key={label}>
                    {label}
                  </div>
                ))}
                <span />
                <div className="col-span-full grid grid-cols-subgrid gap-2 md:max-h-[clamp(10rem,100dvh-31rem,24rem)] md:overflow-y-auto">
                  {list.fields.map((row, i) => (
                    <div className="contents" key={row.id}>
                      {columns.map(([label, field]) =>
                        input(field(i), entry(label, i))
                      )}
                      <IconButton
                        className="size-9"
                        disabled={
                          list.fields.length ===
                          (kind === 'frequencyPolygon' ? 2 : 1)
                        }
                        icon="trash"
                        label={remove({ number: i + 1 })}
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
                onClick={append}
                size="sm"
                type="button"
                variant="outline"
              >
                {add()}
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
