import { type ReactNode, useState } from 'react';
import { BOARD_CATALOG } from '@/api/board.generated';
import { QUESTION_GRAPH_POLYGON_MAX } from '@/api/limits.generated';
import { Icon } from '@/components/ui/Icon';
import { InputError } from '@/components/ui/Input';
import { Switch } from '@/components/ui/Switch';
import { ToolbarButton } from '@/components/ui/ToolbarButton';
import { markFunction } from '@/features/graph/curves';
import { nudgedLabel } from '@/features/graph/measure';
import type { Count, GraphElement, Vec } from '@/features/graph/model';
import { nextVertex } from '@/features/graph/regions';
import { m } from '@/i18n';
import { CommitField, SelectField } from './editorFields';
import type { RowStyle } from './graphSyntax';

type Change = (patch: RowStyle) => void;
type Boundary = Extract<GraphElement, { type: 'expression' | 'arc' }>;
type Stroke = Exclude<
  GraphElement,
  { type: 'formula' | 'text' | 'angle' | 'point' }
>;

/** An erased choice leaves no undefined keys in a stored free mark. */
export function restyled<T extends GraphElement | RowStyle>(
  mark: T,
  patch: RowStyle
): T {
  const next = { ...mark, ...patch };
  for (const key of Object.keys(patch) as (keyof RowStyle)[])
    if (patch[key] === undefined) delete next[key];
  return next;
}

/** Nudge by four drawing pixels, or one with Shift. Reset follows the
 * automatic placement again, including when a point moves. */
export function LabelPosition({
  offset,
  change,
}: {
  offset?: Vec;
  change: Change;
}) {
  return (
    <div className="flex flex-col gap-1">
      <span className="t-label">{m.graph_mark_position()}</span>
      <div className="flex justify-between">
        {(
          [
            ['arrowLeft', m.graph_mark_left(), -1, 0],
            ['arrowUp', m.graph_mark_up(), 0, -1],
            ['arrowDown', m.graph_mark_down(), 0, 1],
            ['arrowRight', m.graph_mark_right(), 1, 0],
          ] as const
        ).map(([icon, label, x, y]) => (
          <ToolbarButton
            key={icon}
            label={label}
            onClick={(event) => {
              const step = event.shiftKey ? 1 : 4;
              change({
                labelOffset: nudgedLabel(offset, [x * step, y * step]),
              });
            }}
            type="button"
          >
            <Icon name={icon} />
          </ToolbarButton>
        ))}
        <ToolbarButton
          disabled={!offset}
          label={m.graph_mark_reset()}
          onClick={() => change({ labelOffset: undefined })}
          type="button"
        >
          <Icon name="undo" />
        </ToolbarButton>
      </div>
    </div>
  );
}

function Shading({
  value,
  onChange,
  optional = true,
}: {
  value: string;
  onChange: (mode: string) => void;
  optional?: boolean;
}) {
  return (
    <SelectField
      label={m.question_ui_graph_shading()}
      onChange={onChange}
      options={[
        ...(optional
          ? [{ label: m.question_ui_graph_none(), value: 'none' }]
          : []),
        { label: m.question_ui_graph_shaded(), value: 'shaded' },
        { label: m.graph_mark_hatch(), value: 'hatched' },
      ]}
      value={value}
    />
  );
}

function FunctionBoundary({
  mark,
  elements,
  target,
  onChange,
}: {
  mark: Extract<Boundary, { type: 'expression' }>;
  elements: GraphElement[];
  target?: string;
  onChange: (id?: string) => void;
}) {
  const choices = elements.flatMap((other, i) =>
    other.id !== mark.id &&
    !other.hidden &&
    other.type === 'expression' &&
    markFunction(other.latex)
      ? [{ label: i + 1 + ' · ' + other.latex, value: 'id:' + other.id }]
      : []
  );
  if (target && !choices.some((choice) => choice.value === 'id:' + target))
    choices.push({ label: m.graph_mark_missing(), value: 'id:' + target });
  return (
    <SelectField
      label={m.graph_mark_fill_to()}
      onChange={(value) =>
        onChange(value === 'base' ? undefined : value.slice(3))
      }
      options={[{ label: m.question_ui_x_axis(), value: 'base' }, ...choices]}
      value={target ? 'id:' + target : 'base'}
    />
  );
}

/** Commit a whole contour together. Each selector starts at the previous
 * endpoint and offers only connected rows, with the last edge closing it. */
function ArcBoundary({
  mark,
  elements,
  change,
}: {
  mark: Extract<Boundary, { type: 'arc' }>;
  elements: GraphElement[];
  change: Change;
}) {
  const [draft, setDraft] = useState<string[]>();
  const ids =
    draft ??
    (typeof mark.fillTo === 'string' ? [mark.fillTo] : (mark.fillTo ?? []));
  const [start, end] = mark.points;
  const visited = new Set<string>();
  const fields: ReactNode[] = [];
  let vertex = end;
  const names = new Map(
    elements.flatMap((e) =>
      e.type === 'point' && e.name ? [[e.id, e.name] as const] : []
    )
  );
  for (let i = 0; i < QUESTION_GRAPH_POLYGON_MAX - 1; i++) {
    const id = ids[i];
    const from = vertex;
    visited.add(from);
    const choices = elements.flatMap((edge, index) => {
      if (
        edge.id === mark.id ||
        edge.hidden ||
        (edge.type !== 'arc' && edge.type !== 'segment')
      )
        return [];
      const to = nextVertex(edge, from);
      if (
        !to ||
        visited.has(to) ||
        (i === QUESTION_GRAPH_POLYGON_MAX - 2 && to !== start)
      )
        return [];
      const number = index + 1;
      const label =
        edge.type === 'arc'
          ? m.graph_mark_arc_choice({ number })
          : m.graph_mark_segment_choice({ number });
      const ends = [names.get(from), names.get(to)];
      return [
        {
          label: ends.every(Boolean) ? label + ' · ' + ends.join(' → ') : label,
          to,
          value: 'id:' + edge.id,
        },
      ];
    });
    const selected = choices.find((c) => c.value === 'id:' + id);
    const position = i;
    fields.push(
      <SelectField
        key={position}
        label={
          i === 0
            ? m.graph_mark_fill_to()
            : m.graph_mark_next_edge({ number: i + 1 })
        }
        onChange={(value) => {
          const choice = choices.find((c) => c.value === value);
          if (!choice) {
            setDraft(undefined);
            change({ fillTo: undefined, hatch: undefined });
            return;
          }
          const path = [...ids.slice(0, position), value.slice(3)];
          if (choice.to !== start) {
            setDraft(path);
            return;
          }
          setDraft(undefined);
          change({ fillTo: path.length === 1 ? path[0] : path });
        }}
        options={[
          { label: m.question_ui_graph_none(), value: 'none' },
          ...choices,
          ...(id && !selected
            ? [{ label: m.graph_mark_missing(), value: 'id:' + id }]
            : []),
        ]}
        value={id ? 'id:' + id : 'none'}
      />
    );
    if (!selected) break;
    vertex = selected.to;
    if (vertex === start) break;
  }
  return (
    <>
      {fields}
      {mark.fillTo && !draft && (
        <Shading
          onChange={(mode) =>
            change({ hatch: mode === 'hatched' || undefined })
          }
          optional={false}
          value={mark.hatch ? 'hatched' : 'shaded'}
        />
      )}
    </>
  );
}

type RangeDraft = { lo: string; hi: string; hatch?: boolean; fillTo?: string };
const FILL_LIMIT = BOARD_CATALOG.limits.NUMBER_MAX;

/** A new fill has no guessed interval. The two ends commit together, so
 * crossing the old interval while editing never saves an inverted pair. */
function FunctionFill({
  mark,
  elements,
  change,
}: {
  mark: Extract<Boundary, { type: 'expression' }>;
  elements: GraphElement[];
  change: Change;
}) {
  const [draft, setDraft] = useState<RangeDraft | null>(null);
  const range = draft ?? {
    fillTo: mark.fillTo,
    hatch: mark.hatch,
    hi: mark.fillRange ? String(mark.fillRange[1]) : '',
    lo: mark.fillRange ? String(mark.fillRange[0]) : '',
  };
  const update = (patch: Partial<RangeDraft>) => {
    const next = { ...range, ...patch };
    const [lo, hi] = [Number(next.lo), Number(next.hi)];
    if (
      !next.lo ||
      !next.hi ||
      !(lo >= -FILL_LIMIT && hi <= FILL_LIMIT && lo < hi)
    ) {
      setDraft(next);
      return;
    }
    setDraft(null);
    change({ fillRange: [lo, hi], fillTo: next.fillTo, hatch: next.hatch });
  };
  const filled = Boolean(draft || mark.fillRange);
  return (
    <>
      <Shading
        onChange={(mode) => {
          if (mode !== 'none')
            return update({ hatch: mode === 'hatched' || undefined });
          setDraft(null);
          change({ fillRange: undefined, fillTo: undefined, hatch: undefined });
        }}
        value={filled ? (range.hatch ? 'hatched' : 'shaded') : 'none'}
      />
      {filled && (
        <>
          <FunctionBoundary
            elements={elements}
            mark={mark}
            onChange={(fillTo) => update({ fillTo })}
            target={range.fillTo}
          />
          <div className="grid grid-cols-2 gap-2">
            <CommitField
              label={m.question_ui_x_minimum()}
              max={FILL_LIMIT}
              min={-FILL_LIMIT}
              onCommit={(lo) => update({ lo })}
              step="any"
              type="number"
              value={range.lo}
            />
            <CommitField
              label={m.question_ui_x_maximum()}
              max={FILL_LIMIT}
              min={-FILL_LIMIT}
              onCommit={(hi) => update({ hi })}
              step="any"
              type="number"
              value={range.hi}
            />
          </div>
          {/* Both ends typed but not a range: the fill is not saved. */}
          {draft?.lo && draft.hi && (
            <InputError>{m.graph_mark_range_invalid()}</InputError>
          )}
        </>
      )}
    </>
  );
}

/** Shared by the selected mark's bar and its row on the objects list. */
export function GraphStyleFields({
  mark,
  elements,
  change,
}: {
  mark: Stroke;
  elements: GraphElement[];
  change: Change;
}) {
  return (
    <>
      <SelectField
        label={m.question_ui_graph_line_style()}
        onChange={(next) =>
          change({
            dash: next === 'dotted' ? 'dotted' : next === 'dashed' || undefined,
          })
        }
        options={[
          { label: m.question_ui_graph_solid(), value: 'solid' },
          { label: m.question_ui_graph_dashed(), value: 'dashed' },
          { label: m.graph_mark_dotted(), value: 'dotted' },
        ]}
        value={
          mark.dash === 'dotted' ? 'dotted' : mark.dash ? 'dashed' : 'solid'
        }
      />
      <SelectField
        label={m.graph_mark_weight()}
        onChange={(next) =>
          change({ weight: next === '2' ? undefined : (Number(next) as Count) })
        }
        options={[
          { label: m.graph_mark_thin(), value: '1' },
          { label: m.graph_mark_normal(), value: '2' },
          { label: m.graph_mark_bold(), value: '3' },
        ]}
        value={String(mark.weight ?? 2)}
      />
      {mark.type === 'segment' && (
        <>
          <SelectField
            label={m.graph_mark_arrows()}
            onChange={(next) =>
              change({
                arrow: next === 'both' ? 'both' : next === 'end' || undefined,
              })
            }
            options={[
              { label: m.question_ui_graph_none(), value: 'none' },
              { label: m.graph_mark_arrow_end(), value: 'end' },
              { label: m.graph_mark_dimension(), value: 'both' },
            ]}
            value={mark.arrow === 'both' ? 'both' : mark.arrow ? 'end' : 'none'}
          />
          <SelectField
            label={m.graph_mark_parallel()}
            onChange={(next) =>
              change({
                parallel: next === '0' ? undefined : (Number(next) as Count),
              })
            }
            options={[
              { label: m.question_ui_graph_none(), value: '0' },
              ...[1, 2, 3].map((n) => ({ label: String(n), value: String(n) })),
            ]}
            value={String(mark.parallel ?? 0)}
          />
          {(mark.label || mark.measure) && (
            <label className="flex items-center justify-between gap-3">
              <span className="t-label">{m.graph_mark_leader()}</span>
              <Switch
                checked={Boolean(mark.leader)}
                onCheckedChange={(on) => change({ leader: on || undefined })}
                size="sm"
              />
            </label>
          )}
        </>
      )}
      {(mark.type === 'polygon' || mark.type === 'sector') && (
        <Shading
          onChange={(next) =>
            change({
              hatch: next === 'hatched' || undefined,
              shade: next === 'shaded' || undefined,
            })
          }
          value={mark.hatch ? 'hatched' : mark.shade ? 'shaded' : 'none'}
        />
      )}
      {mark.type === 'arc' && (
        <ArcBoundary
          change={change}
          elements={elements}
          key={mark.id}
          mark={mark}
        />
      )}
      {mark.type === 'expression' &&
        (markFunction(mark.latex) || mark.fillRange) && (
          <FunctionFill change={change} elements={elements} mark={mark} />
        )}
    </>
  );
}
