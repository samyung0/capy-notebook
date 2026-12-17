import { z } from 'zod';
import { BOARD_CATALOG } from '@/api/board.generated';
import { m } from '@/i18n';
import { textLength } from '@/lib/textLength';

const {
  EXAM_GRID_DIVISIONS_MAX,
  EXAM_GRID_INTERVALS_MAX,
  STATS_BINS_MAX,
  STATS_VALUE_MAX,
  STATS_ROWS_MAX,
  STATS_STEM_MAX,
  STATS_LEAVES_MAX,
  STATS_KEY_MAX,
  STATS_LABEL_MAX,
} = BOARD_CATALOG.limits;

const numberError = () =>
  m.drawing_board_stats_number_invalid({ max: STATS_VALUE_MAX });
const quantity = z
  .number({ error: numberError })
  .refine(
    (value) =>
      Math.abs(value) <= STATS_VALUE_MAX &&
      Math.round(value * 1000) / 1000 === value,
    { error: numberError }
  );
const frequencyError = () =>
  m.drawing_board_stats_freq_invalid({ max: STATS_VALUE_MAX });
const frequency = z
  .number({ error: frequencyError })
  .refine(
    (value) =>
      Number.isInteger(value) && value >= 0 && value <= STATS_VALUE_MAX,
    { error: frequencyError }
  );

/** Text stays exactly as entered, including spaces between leaves. */
function line(max: number, required = true) {
  return z
    .string()
    .refine((text) => !required || text.trim().length > 0, {
      error: () => m.drawing_board_stats_required(),
    })
    .refine(
      (text) => {
        if (text.length > max * 2 || textLength(text) > max) return false;
        for (const char of text) {
          const code = char.charCodeAt(0);
          if (code < 32 || code === 127 || code === 0x20_28 || code === 0x20_29)
            return false;
        }
        return true;
      },
      { error: () => m.drawing_board_stats_text_invalid({ max }) }
    );
}

const positionError = () => m.drawing_board_exam_position_invalid();
const position = z
  .number({ error: positionError })
  .refine(
    (value) =>
      value >= 0 && value <= 100 && Math.round(value * 1000) / 1000 === value,
    { error: positionError }
  );

const five = (n: z.ZodNumber) =>
  z.tuple([n, n, n, n, n]).superRefine((items, ctx) => {
    const index = items.findIndex((value, i) => i > 0 && value < items[i - 1]);
    if (index >= 0)
      ctx.addIssue({
        code: 'custom',
        message: m.drawing_board_stats_order_invalid(),
        path: [index],
      });
    else if (items[0] === items[4])
      ctx.addIssue({
        code: 'custom',
        message: m.drawing_board_stats_span_invalid(),
        path: [4],
      });
  });

const binsError = () =>
  m.drawing_board_stats_bins_invalid({ max: STATS_BINS_MAX });
const rowsError = (max: number) => () =>
  m.drawing_board_stats_rows_invalid({ max });
const borderless = z.boolean().optional();
const boxStyle = {
  boldBox: z.boolean().optional(),
  borderless,
  noCaps: z.boolean().optional(),
  noFill: z.boolean().optional(),
  shallowBox: z.boolean().optional(),
  titleAtEnd: z.boolean().optional(),
};

const grouped = z
  .strictObject({
    borderless,
    edges: z
      .array(quantity)
      .min(2, { error: binsError })
      .max(STATS_BINS_MAX + 1, { error: binsError })
      .superRefine((edges, ctx) => {
        const index = edges.findIndex(
          (value, i) => i > 0 && value <= edges[i - 1]
        );
        if (index >= 0)
          ctx.addIssue({
            code: 'custom',
            message: m.drawing_board_stats_edges_invalid(),
            path: [index],
          });
      }),
    frequencies: z
      .array(frequency)
      .min(1, { error: binsError })
      .max(STATS_BINS_MAX, { error: binsError })
      .refine((values) => values.some((value) => value > 0), {
        error: () => m.drawing_board_stats_positive(),
      }),
    kind: z.enum(['histogram', 'frequencyPolygon', 'cumulativeFrequency']),
    straight: z.boolean().optional(),
    xLabel: line(STATS_LABEL_MAX),
    yLabel: line(STATS_LABEL_MAX),
  })
  .refine(
    (data) =>
      data.kind === 'cumulativeFrequency' || data.straight === undefined,
    { path: ['straight'] }
  )
  .refine(
    (data) => data.kind !== 'frequencyPolygon' || data.frequencies.length >= 2,
    { error: () => m.drawing_board_stats_polygon_bins(), path: ['frequencies'] }
  )
  .refine((data) => data.edges.length === data.frequencies.length + 1, {
    error: binsError,
    path: ['edges'],
  });

const divisionsError = () =>
  m.drawing_board_exam_divisions_invalid({ max: EXAM_GRID_DIVISIONS_MAX });
const examAxis = z
  .strictObject({
    divisions: z
      .number({ error: divisionsError })
      .refine(
        (n) => Number.isInteger(n) && n >= 1 && n <= EXAM_GRID_DIVISIONS_MAX,
        { error: divisionsError }
      ),
    label: line(STATS_LABEL_MAX, false),
    max: quantity,
    min: quantity,
    step: quantity,
  })
  .superRefine((axis, ctx) => {
    // Compare integer thousandths to keep exact decimal endpoints at the limit.
    const span = Math.round(axis.max * 1000) - Math.round(axis.min * 1000);
    const step = Math.round(axis.step * 1000);
    if (span <= 0)
      ctx.addIssue({
        code: 'custom',
        message: m.drawing_board_exam_range_invalid(),
        path: ['max'],
      });
    else if (step <= 0 || step > span)
      ctx.addIssue({
        code: 'custom',
        message: m.drawing_board_exam_step_invalid(),
        path: ['step'],
      });
    else if (span * axis.divisions > step * EXAM_GRID_INTERVALS_MAX)
      ctx.addIssue({
        code: 'custom',
        message: m.drawing_board_exam_intervals_invalid({
          max: EXAM_GRID_INTERVALS_MAX,
        }),
        path: ['divisions'],
      });
  });
export type ExamAxis = z.infer<typeof examAxis>;

const shortLabel = line(STATS_STEM_MAX, false);

// A schematic stores drawing positions independently of the text printed on
// the axis. It must never inherit a numerical answer from another mode.
export const schematicBox = z
  .strictObject({
    axisLabel: line(STATS_LABEL_MAX, false).optional(),
    ...boxStyle,
    kind: z.literal('box'),
    labels: z
      .tuple([shortLabel, shortLabel, shortLabel, shortLabel, shortLabel])
      .optional(),
    positions: five(position),
  })
  .refine((data) => data.labels !== undefined || data.axisLabel === undefined, {
    error: () => m.drawing_board_stats_required(),
    path: ['axisLabel'],
  });

const numericBox = z
  .strictObject({
    axis: examAxis.optional(),
    ...boxStyle,
    kind: z.literal('box'),
    values: five(quantity),
  })
  .superRefine(({ axis, values }, ctx) => {
    if (!axis) return;
    for (const key of ['min', 'max'] as const) {
      if (key === 'min' ? axis.min > values[0] : axis.max < values[4])
        ctx.addIssue({
          code: 'custom',
          message: m.drawing_board_exam_enclose(),
          path: ['axis', key],
        });
    }
  });

const examBars = z.strictObject({
  bars: z
    .array(
      z.strictObject({
        category: line(STATS_STEM_MAX),
        height: position,
        label: shortLabel,
      })
    )
    .min(1, { error: rowsError(STATS_BINS_MAX) })
    .max(STATS_BINS_MAX, { error: rowsError(STATS_BINS_MAX) })
    .refine((bars) => bars.some((bar) => bar.height > 0), {
      error: () => m.drawing_board_exam_height_required(),
    }),
  barWidth: z.enum(['narrow', 'wide']).optional(),
  borderless,
  darkHatch: z.boolean().optional(),
  denseHatch: z.boolean().optional(),
  kind: z.literal('examBars'),
  thickHatch: z.boolean().optional(),
  xLabel: line(STATS_LABEL_MAX, false),
  yLabel: line(STATS_LABEL_MAX, false),
});

// Check the selected branch directly in the editor to retain cell errors
// while a numerical field is still empty.
export const standardStatistics = z.discriminatedUnion('kind', [
  z.strictObject({
    borderless,
    kind: z.literal('examGrid'),
    x: examAxis,
    y: examAxis,
  }),
  examBars,
  numericBox,
  grouped,
  z.strictObject({
    borderless,
    headings: z
      .strictObject({
        leaves: line(STATS_LABEL_MAX),
        stem: line(STATS_LABEL_MAX),
      })
      .optional(),
    key: line(STATS_KEY_MAX).optional(),
    kind: z.literal('stemLeaf'),
    rows: z
      .array(
        z.strictObject({
          leaves: line(STATS_LEAVES_MAX, false),
          stem: line(STATS_STEM_MAX),
        })
      )
      .min(1, { error: rowsError(STATS_ROWS_MAX) })
      .max(STATS_ROWS_MAX, { error: rowsError(STATS_ROWS_MAX) }),
  }),
]);
export const statisticsSchema = z.union([standardStatistics, schematicBox]);
export type Statistics = z.infer<typeof statisticsSchema>;
export type StatisticsKind = Statistics['kind'];

/** The diagram's name; straight cumulative joins make a polygon, as HKDSE
 * names it, and the smooth graph a curve. */
export function statisticsName(kind: StatisticsKind, straight = false) {
  switch (kind) {
    case 'examBars':
      return m.drawing_board_exam_bars();
    case 'examGrid':
      return m.drawing_board_exam_grid();
    case 'box':
      return m.drawing_board_stats_box();
    case 'frequencyPolygon':
      return m.drawing_board_stats_polygon();
    case 'cumulativeFrequency':
      return straight
        ? m.drawing_board_stats_cumulative_polygon()
        : m.drawing_board_stats_curve();
    case 'histogram':
      return m.drawing_board_stats_histogram();
    case 'stemLeaf':
      return m.drawing_board_stats_stem_leaf();
  }
}
