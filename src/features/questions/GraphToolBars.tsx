/* The graph editor's two bars for geometry (Epo 2026-12-05): the tool row
 * grouped into nine buttons (C1), and the small bar over a selected point or
 * construction (D1), whose choices are what an answer board, which has no
 * objects list, can change on a mark. */
import { useEffect, useRef, useState } from 'react';
import * as limits from '@/api/limits.generated';
import { BlockToolbar } from '@/components/ui/BlockToolbar';
import { Icon } from '@/components/ui/Icon';
import { Input } from '@/components/ui/Input';
import {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/Popover';
import { Separator } from '@/components/ui/Separator';
import { ToolbarButton } from '@/components/ui/ToolbarButton';
import {
  ToolbarPopoverContent,
  ToolbarPopoverItem,
} from '@/components/ui/ToolbarPopover';
import {
  POLYGON_CORNERS_MAX,
  POLYGON_CORNERS_MIN,
} from '@/features/blocksuite/polygonShape';
import { ANGLE_SCALES } from '@/features/graph/angleStyle';
import { angleLabel, segmentLabel } from '@/features/graph/measure';
import type { GraphElement, Vec } from '@/features/graph/model';
import {
  BOARD_POLYGONS,
  type BoardPolygon,
  type ShapePick,
} from '@/features/graph/shapeKinds';
import { toolIcon } from '@/features/graph/toolIcons';
import {
  type GraphTools,
  TOOLS,
  type Tool,
  type ToolGroup,
  toolsFor,
} from '@/features/graph/tools';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { SelectField } from './editorFields';
import { GraphConstruction } from './GraphConstruction';
import { GraphStyleFields, LabelPosition, restyled } from './GraphStyleFields';
import { useCommitted } from './useCommitted';

export function ToolIcon({
  className,
  name,
}: {
  className?: string;
  name: string;
}) {
  return (
    <span
      aria-hidden
      className={cn('contents', className)}
      // The plane's own SVG strings, one set for both editors.
      dangerouslySetInnerHTML={{ __html: toolIcon(name) }}
    />
  );
}

type Offered = (typeof TOOLS)[number];

/** The row and its group popovers: 36 px buttons and icons of 24, 32 px
 * under 380 px so its nine fit a 360 px phone. */
function RowBar({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <BlockToolbar
      className={cn(
        '@min-[380px]:[--toolbar-button:36px] [--toolbar-button:32px] [--toolbar-icon:24px] sm:p-1 sm:[--toolbar-button:36px]',
        className
      )}
    >
      {children}
    </BlockToolbar>
  );
}

/** The Shapes panel's tiles (Epo 2026-12-06, F1, N1): the board's
 * polygons, a regular polygon and Polygon, the mock's icons. */
const SHAPE_TILES: Record<BoardPolygon | 'regular', [() => string, string]> = {
  diamond: [m.drawing_board_diamond, '<path d="M12 4l8 8-8 8-8-8z"/>'],
  hexagon: [m.drawing_board_hexagon, '<path d="M8 5h8l4 7-4 7H8l-4-7z"/>'],
  parallelogram: [
    m.drawing_board_parallelogram,
    '<path d="M8 6h12l-4 12H4z"/>',
  ],
  pentagon: [m.drawing_board_pentagon, '<path d="M12 4l8 6-3 9H7l-3-9z"/>'],
  rect: [m.drawing_board_square, '<rect x="5" y="5" width="14" height="14"/>'],
  regular: [
    m.drawing_board_regular_polygon,
    '<path d="M12 3.5l6.6 3.2 1.6 7.1-4.5 5.7H8.3l-4.5-5.7 1.6-7.1z"/>',
  ],
  rightTriangle: [m.drawing_board_right_triangle, '<path d="M5 5v14h14z"/>'],
  trapezium: [m.drawing_board_trapezium, '<path d="M8 6h8l4 12H4z"/>'],
  triangle: [m.drawing_board_triangle, '<path d="M12 5l8 14H4z"/>'],
};
const POLYGON_TILE =
  '<path d="M4 17l5-11 11 4-4 9z"/><circle cx="4" cy="17" r="1.6" fill="currentColor"/><circle cx="9" cy="6" r="1.6" fill="currentColor"/><circle cx="20" cy="10" r="1.6" fill="currentColor"/><circle cx="16" cy="19" r="1.6" fill="currentColor"/>';
const Tile = ({ paths }: { paths: string }) => (
  <span
    aria-hidden
    className="contents"
    dangerouslySetInnerHTML={{ __html: svg(paths, 24) }}
  />
);

/** Shapes (F1): a button with the picked tile and its word, opening the
 * tiles and the regular polygon's Sides above the row. A tile picks the
 * Shapes tool, which stands it on a side (K1); Polygon is clicked corner by
 * corner. */
function ShapesButton({ tools }: { tools: GraphTools }) {
  const [open, setOpen] = useState(false);
  const active = tools.tool();
  const pick = tools.shapePick();
  const choose = (next: ShapePick) => {
    tools.pickShape(next);
    setOpen(false);
  };
  const tile = active === 'polygon' ? POLYGON_TILE : SHAPE_TILES[pick.kind][1];
  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger asChild>
        <WordButton
          active={active === 'shape' || active === 'polygon'}
          label={m.drawing_board_shapes()}
        >
          <Tile paths={tile} />
          {m.drawing_board_shapes()}
        </WordButton>
      </PopoverTrigger>
      <ToolbarPopoverContent
        className="flex w-fit flex-col gap-1.5 p-2 text-[12px] text-fg-muted"
        onOpenAutoFocus={(event) => event.preventDefault()}
        side="top"
        sideOffset={8}
      >
        <div className="grid grid-cols-[repeat(5,30px)] gap-1 [--toolbar-button:30px] [--toolbar-icon:18px]">
          {[...BOARD_POLYGONS, 'regular' as const].map((kind) => (
            <ToolbarButton
              active={active === 'shape' && pick.kind === kind}
              key={kind}
              label={SHAPE_TILES[kind][0]()}
              onClick={() => choose({ ...pick, kind })}
              tooltipSide="top"
            >
              <Tile paths={SHAPE_TILES[kind][1]} />
            </ToolbarButton>
          ))}
          <ToolbarButton
            active={active === 'polygon'}
            label={m.drawing_board_polygon_by_corners()}
            onClick={() => {
              tools.pick('polygon');
              setOpen(false);
            }}
            tooltipSide="top"
          >
            <Tile paths={POLYGON_TILE} />
          </ToolbarButton>
        </div>
        <div className="flex items-center gap-1.5 [--toolbar-button:22px] [--toolbar-icon:14px]">
          {m.drawing_board_sides()}
          <ToolbarButton
            className="border border-line"
            disabled={pick.sides <= POLYGON_CORNERS_MIN}
            label={m.drawing_board_sides_fewer()}
            onClick={() =>
              tools.pickShape({
                kind: 'regular',
                sides: Math.max(POLYGON_CORNERS_MIN, pick.sides - 1),
              })
            }
            tooltip={false}
          >
            <Icon name="minus" />
          </ToolbarButton>
          <b className="min-w-3.5 text-center text-fg">{pick.sides}</b>
          <ToolbarButton
            className="border border-line"
            disabled={pick.sides >= POLYGON_CORNERS_MAX}
            label={m.drawing_board_sides_more()}
            onClick={() =>
              tools.pickShape({
                kind: 'regular',
                sides: Math.min(POLYGON_CORNERS_MAX, pick.sides + 1),
              })
            }
            tooltip={false}
          >
            <Icon name="plus" />
          </ToolbarButton>
        </div>
      </ToolbarPopoverContent>
    </Popover>
  );
}

/** The tool row (C1): Select, Point, Segment ▸ Segment, Line, Vector,
 * Polygon, Circle ▸ Circle, Arc, Sector, Ellipse, Angle, Curve, Text ▸
 * Label, Formula, Erase. A group's button picks the tool it shows and opens
 * its tools above the row; it keeps the one last picked. A shape's figure
 * (Epo 2026-12-06, F1) offers its own tools, Shapes after Segment holding
 * Polygon. */
export function GraphToolRow({
  className,
  only,
  polar,
  tools,
}: {
  className?: string;
  /** A shape's own tools. */
  only?: readonly Tool[];
  polar: boolean;
  tools: GraphTools;
}) {
  const [last, setLast] = useState<Partial<Record<ToolGroup, Tool>>>({});
  const [open, setOpen] = useState<ToolGroup | null>(null);
  const active = tools.tool();
  // A key picks a group's tool too: its button shows it from then on.
  useEffect(() => {
    const group = TOOLS.find(({ id }) => id === active)?.group;
    if (group)
      setLast((now) =>
        now[group] === active ? now : { ...now, [group]: active }
      );
  }, [active]);
  const shapes = Boolean(only?.includes('shape'));
  const offered = toolsFor(polar, only).filter(
    ({ id }) => !(shapes && id === 'polygon')
  );
  const buttons: (
    | Offered
    | { group: ToolGroup; members: Offered[] }
    | { shapes: true }
  )[] = [];
  for (const each of offered) {
    const members = offered.filter(
      ({ group }) => group && group === each.group
    );
    if (!each.group || members.length < 2) buttons.push(each);
    else if (
      !buttons.some(
        (button) => 'members' in button && button.group === each.group
      )
    )
      buttons.push({ group: each.group, members });
    // Shapes after Segment's button.
    if (
      shapes &&
      each.group === 'segment' &&
      !buttons.some((b) => 'shapes' in b)
    )
      buttons.push({ shapes: true });
  }
  const pick = (id: Tool) => tools.pick(id);
  return (
    <RowBar className={className}>
      {buttons.map((button) => {
        if ('shapes' in button)
          return <ShapesButton key="shapes" tools={tools} />;
        if (!('members' in button))
          return (
            <ToolbarButton
              active={active === button.id}
              key={button.id}
              label={button.label()}
              onClick={() => pick(button.id)}
              shortcut={button.key}
              tooltipSide="top"
            >
              <ToolIcon name={button.icon} />
            </ToolbarButton>
          );
        const { group, members } = button;
        const shown =
          members.find(({ id }) => id === active) ??
          members.find(({ id }) => id === last[group]) ??
          members[0];
        return (
          <Popover
            key={group}
            onOpenChange={(next) => setOpen(next ? group : null)}
            open={open === group}
          >
            <PopoverTrigger asChild>
              <ToolbarButton
                active={members.some(({ id }) => id === active)}
                // A group's corner mark, as GeoGebra's toolboxes show one.
                className="relative before:pointer-events-none before:absolute before:right-[3px] before:bottom-[3px] before:size-0 before:border-b-[5px] before:border-b-fg-muted before:border-l-[5px] before:border-l-transparent before:content-['']"
                label={shown.label()}
                onClick={() => pick(shown.id)}
                shortcut={shown.key}
                tooltipSide="top"
              >
                <ToolIcon name={shown.icon} />
              </ToolbarButton>
            </PopoverTrigger>
            <PopoverContent
              className="w-fit border-0 bg-transparent p-0 shadow-none"
              onOpenAutoFocus={(event) => event.preventDefault()}
              side="top"
              sideOffset={8}
            >
              <RowBar>
                {members.map((tool) => (
                  <ToolbarButton
                    active={active === tool.id}
                    key={tool.id}
                    label={tool.label()}
                    onClick={() => {
                      setLast((now) => ({ ...now, [group]: tool.id }));
                      setOpen(null);
                      pick(tool.id);
                    }}
                    shortcut={tool.key}
                    tooltipSide="top"
                  >
                    <ToolIcon name={tool.icon} />
                  </ToolbarButton>
                ))}
              </RowBar>
            </PopoverContent>
          </Popover>
        );
      })}
    </RowBar>
  );
}

type Barred = Exclude<GraphElement, { type: 'formula' | 'text' }>;
type Stroke = Exclude<Barred, { type: 'angle' | 'point' }>;

/** The mock's small icons: arcs at a vertex and dashes. */
const svg = (paths: string, size = 20) =>
  `<svg aria-hidden="true" fill="none" height="${size}" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" viewBox="0 0 ${size} ${size}" width="${size}">${paths}</svg>`;
const ARC_ICONS = [
  '<path d="M3 16h14M3 16l9-11"/><path d="M9 16a6 6 0 0 0-2.2-4.6"/>',
  '<path d="M3 16h14M3 16l9-11"/><path d="M8 16a5 5 0 0 0-1.8-3.8M11 16a8 8 0 0 0-2.9-6.2"/>',
  '<path d="M3 16h14M3 16l9-11"/><path d="M7 16a4 4 0 0 0-1.5-3M10 16a7 7 0 0 0-2.5-5.4M13 16a10 10 0 0 0-3.6-7.7"/>',
];
const DASHES = '<path d="M3 10h3M9 10h3M15 10h2"/>';
const Glyph = ({ paths }: { paths: string }) => (
  <span
    aria-hidden
    className="contents"
    dangerouslySetInnerHTML={{ __html: svg(paths) }}
  />
);
/** A button of words, as wide as they are; its words are its label. With
 * `dropdown`, its menu's small chevron after them, as the mock draws it. */
function WordButton({
  className,
  dropdown,
  ...props
}: React.ComponentProps<typeof ToolbarButton>) {
  return (
    <ToolbarButton
      className={cn(
        'w-auto px-1.5 text-[13px]',
        dropdown && 'gap-1.5 [&_svg]:size-3',
        className
      )}
      dropdown={dropdown}
      tooltip={false}
      {...props}
    />
  );
}
const Divider = () => (
  <Separator className="mx-0.5 h-5 self-center" orientation="vertical" />
);

/** Text typed in place on the bar: a point's name or a label, written when
 * left or on Enter (`useCommitted`); Escape puts it back. */
function TextField({
  focus,
  label,
  onCommit,
  value,
}: {
  focus?: boolean;
  label: string;
  onCommit: (text: string) => void;
  value: string;
}) {
  const { cancel, input } = useCommitted(value, (text) => {
    if (text.trim() !== value) onCommit(text.trim());
  });
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focus) field.current?.select();
  }, [focus]);
  return (
    <Input
      aria-label={label}
      className="text-[13px]"
      maxLength={limits.QUESTION_GRAPH_NAME_MAX}
      ref={field}
      size="sm"
      wrapperClassName="h-8 w-16 bg-transparent"
      {...input}
      onKeyDown={(event) => {
        // Kept from the editor, which would close on Escape.
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          cancel();
          event.currentTarget.blur();
        } else input.onKeyDown(event);
      }}
    />
  );
}

/** Measured, typed or no label, on an angle (Size) or a segment (Length). A
 * student's answer offers Text and None only (L1). */
function LabelChoice({
  mark,
  measures,
  points,
  onUpdate,
}: {
  mark: Extract<Barred, { type: 'angle' | 'segment' }>;
  measures: boolean;
  points: ReadonlyMap<string, Vec>;
  onUpdate: (mark: GraphElement) => void;
}) {
  const [typing, setTyping] = useState(false);
  useEffect(() => setTyping(false), [mark.id]);
  const measured =
    mark.type === 'angle' ? m.graph_mark_size() : m.graph_mark_length();
  const size =
    mark.type === 'angle'
      ? angleLabel({ ...mark, measure: true }, points)
      : segmentLabel({ ...mark, measure: true }, points);
  const mode = mark.measure
    ? 'measure'
    : mark.label || typing
      ? 'text'
      : 'none';
  const { label: _, measure: __, ...bare } = mark;
  const shown =
    mode === 'measure'
      ? measured
      : mode === 'text'
        ? m.graph_mark_text()
        : m.graph_mark_label();
  return (
    <>
      <Popover>
        <PopoverTrigger asChild>
          <WordButton
            active={mode !== 'none'}
            dropdown
            label={m.graph_mark_label()}
          >
            {shown}
          </WordButton>
        </PopoverTrigger>
        <ToolbarPopoverContent align="start" className="w-50">
          {measures && (
            <PopoverClose asChild>
              <ToolbarPopoverItem
                label={measured}
                onClick={() => {
                  setTyping(false);
                  onUpdate({ ...bare, measure: true });
                }}
                selected={mode === 'measure'}
                shortcut={size}
              />
            </PopoverClose>
          )}
          <PopoverClose asChild>
            <ToolbarPopoverItem
              label={m.graph_mark_text_choice()}
              onClick={() => {
                setTyping(true);
                if (mark.measure)
                  onUpdate(mark.label ? { ...bare, label: mark.label } : bare);
              }}
              selected={mode === 'text'}
            />
          </PopoverClose>
          <PopoverClose asChild>
            <ToolbarPopoverItem
              label={m.question_ui_graph_none()}
              onClick={() => {
                setTyping(false);
                onUpdate(bare);
              }}
              selected={mode === 'none'}
            />
          </PopoverClose>
        </ToolbarPopoverContent>
      </Popover>
      {mode === 'text' && (
        <TextField
          focus={typing}
          label={m.graph_mark_label()}
          onCommit={(text) => onUpdate(text ? { ...bare, label: text } : bare)}
          value={mark.label ?? ''}
        />
      )}
    </>
  );
}

/** A point's dot hidden or shown, its name kept either way: the button says
 * what a press does (Epo 2026-12-07). */
function DotButton({
  mark,
  onUpdate,
}: {
  mark: Extract<GraphElement, { type: 'point' }>;
  onUpdate: (mark: GraphElement) => void;
}) {
  const { dotless, ...rest } = mark;
  const label = dotless ? m.graph_mark_show_dot() : m.graph_mark_hide_dot();
  return (
    <WordButton
      label={label}
      onClick={() => onUpdate(dotless ? rest : { ...rest, dotless: true })}
    >
      {label}
    </WordButton>
  );
}

/** The bar over the one selected point or construction (D1), placed by the
 * editor over the mark (`barRef`): an angle's label, arcs and Reflex; a
 * point's name and dot; a segment's label, marks and style; an arc's or
 * sector's fill, stroke and Swap ends; Delete on each it changes. */
export function GraphMarkBar({
  barRef,
  elements,
  mark,
  measures,
  canConstruct,
  onConstruct,
  onDelete,
  onUpdate,
  points,
}: {
  barRef: (bar: HTMLDivElement | null) => void;
  elements: GraphElement[];
  mark: GraphElement;
  measures: boolean;
  canConstruct: GraphTools['canConstruct'];
  onConstruct: GraphTools['construct'];
  /** None where Delete would change nothing (a nameless point that stays). */
  onDelete?: () => void;
  onUpdate: (mark: GraphElement) => void;
  points: ReadonlyMap<string, Vec>;
}) {
  const remove = onDelete && (
    <>
      <Divider />
      <ToolbarButton label={m.action_delete()} onClick={onDelete}>
        <Icon name="trash" />
      </ToolbarButton>
    </>
  );
  const style = (each: Stroke) => (
    <Popover>
      <PopoverTrigger asChild>
        <ToolbarButton label={m.graph_mark_line_style()}>
          <Glyph paths={DASHES} />
        </ToolbarButton>
      </PopoverTrigger>
      <ToolbarPopoverContent className="max-h-(--radix-popover-content-available-height) w-60 space-y-3 overflow-y-auto p-3">
        <GraphStyleFields
          change={(patch) => onUpdate(restyled(each, patch))}
          elements={elements}
          mark={each}
        />
      </ToolbarPopoverContent>
    </Popover>
  );
  const shade = (each: Extract<Barred, { type: 'polygon' | 'sector' }>) => (
    <WordButton
      active={Boolean(each.shade || each.hatch)}
      label={m.graph_mark_shade()}
      onClick={() =>
        onUpdate(
          restyled(each, {
            hatch: undefined,
            shade: each.shade || each.hatch ? undefined : true,
          })
        )
      }
    >
      {m.graph_mark_shade()}
    </WordButton>
  );
  const position =
    (mark.type === 'point' && mark.name) ||
    mark.type === 'angle' ||
    (mark.type === 'segment' && (mark.label || mark.measure)) ? (
      <Popover>
        <PopoverTrigger asChild>
          <ToolbarButton label={m.graph_mark_position()}>
            <Icon name="move" />
          </ToolbarButton>
        </PopoverTrigger>
        <ToolbarPopoverContent className="w-56 p-3">
          {mark.type === 'angle' && (
            <div className="flex flex-col gap-2">
              {(['arcScale', 'labelDistance'] as const).map((key) => (
                <SelectField
                  key={key}
                  label={
                    key === 'arcScale'
                      ? m.graph_angle_radius()
                      : m.graph_angle_distance()
                  }
                  onChange={(value) =>
                    onUpdate(
                      restyled(mark, {
                        [key]: value === '1' ? undefined : Number(value),
                      })
                    )
                  }
                  options={ANGLE_SCALES.map((value) => ({
                    label: `${value * 100}%`,
                    value: String(value),
                  }))}
                  value={String(mark[key] ?? 1)}
                />
              ))}
            </div>
          )}
          {(mark.type !== 'angle' || mark.label || mark.measure) && (
            <LabelPosition
              change={(patch) => onUpdate(restyled(mark, patch))}
              offset={mark.labelOffset}
            />
          )}
        </ToolbarPopoverContent>
      </Popover>
    ) : null;
  let body: React.ReactNode = null;
  switch (mark.type) {
    case 'angle':
      body = (
        <>
          <LabelChoice
            mark={mark}
            measures={measures}
            onUpdate={onUpdate}
            points={points}
          />
          <Divider />
          {ARC_ICONS.map((paths, i) => {
            const count = i + 1;
            const { arcs: _, ...rest } = mark;
            return (
              <ToolbarButton
                active={(mark.arcs ?? 1) === count}
                key={paths}
                label={[
                  m.graph_mark_one_arc,
                  m.graph_mark_two_arcs,
                  m.graph_mark_three_arcs,
                ][i]()}
                onClick={() =>
                  onUpdate(count === 1 ? rest : { ...rest, arcs: count })
                }
              >
                <Glyph paths={paths} />
              </ToolbarButton>
            );
          })}
          <Divider />
          <WordButton
            active={Boolean(mark.reflex)}
            label={m.graph_mark_reflex()}
            onClick={() =>
              onUpdate(
                restyled(mark, { reflex: mark.reflex ? undefined : true })
              )
            }
          >
            {m.graph_mark_reflex()}
          </WordButton>
        </>
      );
      break;
    case 'point':
      body = (
        <>
          <TextField
            label={m.graph_mark_name()}
            onCommit={(name) => {
              const { name: _, ...rest } = mark;
              onUpdate(name ? { ...rest, name } : rest);
            }}
            value={mark.name ?? ''}
          />
          <Divider />
          <DotButton mark={mark} onUpdate={onUpdate} />
        </>
      );
      break;
    case 'segment':
      body = (
        <>
          <LabelChoice
            mark={mark}
            measures={measures}
            onUpdate={onUpdate}
            points={points}
          />
          <Divider />
          <Popover>
            <PopoverTrigger asChild>
              <WordButton
                active={Boolean(mark.ticks)}
                dropdown
                label={m.graph_mark_ticks()}
              >
                | ‖
              </WordButton>
            </PopoverTrigger>
            <ToolbarPopoverContent align="start" className="w-40">
              {['0', '|', '‖', '⫴'].map((glyph, ticks) => {
                const { ticks: _, ...rest } = mark;
                return (
                  <PopoverClose asChild key={glyph}>
                    <ToolbarPopoverItem
                      label={ticks ? glyph : m.question_ui_graph_none()}
                      onClick={() =>
                        onUpdate(ticks ? { ...rest, ticks } : rest)
                      }
                      selected={(mark.ticks ?? 0) === ticks}
                    />
                  </PopoverClose>
                );
              })}
            </ToolbarPopoverContent>
          </Popover>
          {style(mark)}
        </>
      );
      break;
    case 'arc':
    case 'sector':
      body = (
        <>
          {mark.type === 'sector' && shade(mark)}
          {style(mark)}
          <WordButton
            label={m.graph_mark_swap_ends()}
            // The other way round on the same circle: a minor sector becomes
            // the major one.
            onClick={() => {
              const { clockwise, ...rest } = mark;
              onUpdate(clockwise ? rest : { ...rest, clockwise: true });
            }}
          >
            {m.graph_mark_swap_ends()}
          </WordButton>
        </>
      );
      break;
    case 'polygon':
      body = (
        <>
          {shade(mark)}
          {style(mark)}
        </>
      );
      break;
    case 'line':
    case 'expression':
    case 'ellipse':
    case 'polyline':
    case 'curve':
    case 'circle':
      body = style(mark);
      break;
    default:
      return null;
  }
  return (
    <BlockToolbar
      // 32 px buttons with icons of 20.
      className="absolute top-0 left-0 z-10 max-w-[calc(100%-16px)] flex-wrap justify-center gap-0.5 p-[3px] [--toolbar-button:32px] [--toolbar-icon:20px] sm:p-[3px] sm:[--toolbar-button:32px]"
      ref={barRef}
    >
      {body}
      {measures &&
        (mark.type === 'point' ||
          mark.type === 'segment' ||
          mark.type === 'line' ||
          mark.type === 'angle') && (
          <Popover>
            <PopoverTrigger asChild>
              <WordButton dropdown label={m.graph_construct()}>
                {m.graph_construct()}
              </WordButton>
            </PopoverTrigger>
            <ToolbarPopoverContent className="max-h-(--radix-popover-content-available-height) w-64 overflow-y-auto p-3">
              <GraphConstruction
                canConstruct={canConstruct}
                elements={elements}
                mark={mark}
                onConstruct={onConstruct}
              />
            </ToolbarPopoverContent>
          </Popover>
        )}
      {position}
      {remove}
    </BlockToolbar>
  );
}
