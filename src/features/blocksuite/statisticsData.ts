import { z } from 'zod';
import { BOARD_CATALOG } from '@/api/board.generated';
import { m } from '@/i18n';
import { textLength } from '@/lib/textLength';

const {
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

const values = z
  .tuple([quantity, quantity, quantity, quantity, quantity])
  .superRefine((items, ctx) => {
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
const rowsError = () =>
  m.drawing_board_stats_rows_invalid({ max: STATS_ROWS_MAX });
const grouped = z
  .strictObject({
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
    xLabel: line(STATS_LABEL_MAX),
    yLabel: line(STATS_LABEL_MAX),
  })
  .refine(
    (data) => data.kind !== 'frequencyPolygon' || data.frequencies.length >= 2,
    { error: () => m.drawing_board_stats_polygon_bins(), path: ['frequencies'] }
  )
  .refine((data) => data.edges.length === data.frequencies.length + 1, {
    error: binsError,
    path: ['edges'],
  });

export const statisticsSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('box'), values }),
  grouped,
  z.strictObject({
    key: line(STATS_KEY_MAX),
    kind: z.literal('stemLeaf'),
    rows: z
      .array(
        z.strictObject({
          leaves: line(STATS_LEAVES_MAX, false),
          stem: line(STATS_STEM_MAX),
        })
      )
      .min(1, { error: rowsError })
      .max(STATS_ROWS_MAX, { error: rowsError }),
  }),
]);
export type Statistics = z.infer<typeof statisticsSchema>;
export type StatisticsKind = Statistics['kind'];

export function statisticsName(kind: StatisticsKind) {
  switch (kind) {
    case 'box':
      return m.drawing_board_stats_box();
    case 'frequencyPolygon':
      return m.drawing_board_stats_polygon();
    case 'cumulativeFrequency':
      return m.drawing_board_stats_curve();
    case 'histogram':
      return m.drawing_board_stats_histogram();
    case 'stemLeaf':
      return m.drawing_board_stats_stem_leaf();
  }
}
