/* The graph editor's two bars for geometry (Epo 2026-12-05): the tool row
 * grouped into nine buttons (C1), and the small bar over a selected point or
 * construction (D1), whose choices are what an answer board, which has no
 * objects list, can change on a mark. */
import { useEffect, useRef, useState } from 'react';
import * as limits from '@/api/limits.generated';
import { BlockToolbar } from '@/components/ui/BlockToolbar';
import { Icon } from '@/components/ui/Icon';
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
import { angleLabel, segmentLabel } from '@/features/graph/measure';
import type { GraphElement, Vec } from '@/features/graph/model';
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

/** The row's buttons and its group popovers: 36 px buttons and icons of 24,
 * 32 px under 380 px so its nine fit a 360 px phone. */
const ROW_SIZES =
  '@min-[380px]:[--toolbar-button:36px] [--toolbar-button:32px] [--toolbar-icon:24px] sm:p-1 sm:[--toolbar-button:36px]';
/** A group's corner mark, as GeoGebra's toolboxes show one. */
const GROUP_MARK =
  "relative before:pointer-events-none before:absolute before:size-0 before:right-[3px] before:bottom-[3px] before:border-b-[5px] before:border-b-fg-muted before:border-l-[5px] before:border-l-transparent before:content-['']";

type Offered = (typeof TOOLS)[number];

/** The tool row (C1): Select, Point, Segment ▸ Segment, Line, Vector,
 * Polygon, Circle ▸ Circle, Arc, Sector, Ellipse, Angle, Curve, Text ▸
 * Label, Formula, Erase. A group's button picks the tool it shows and opens
 * its tools above the row; it keeps the one last picked. */
export function GraphToolRow({
  className,
  polar,
  tools,
}: {
  className?: string;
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
  const offered = toolsFor(polar);
  const buttons: (Offered | { group: ToolGroup; members: Offered[] })[] = [];
  for (const each of offered) {
    if (!each.group) buttons.push(each);
    else if (
      !buttons.some(
        (button) => 'members' in button && button.group === each.group
      )
    )
      buttons.push({
        group: each.group,
        members: offered.filter(({ group }) => group === each.group),
      });
  }
  const pick = (id: Tool) => tools.pick(id);
  return (
    <BlockToolbar className={cn(ROW_SIZES, className)}>
      {buttons.map((button) => {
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
                className={GROUP_MARK}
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
              <BlockToolbar className={ROW_SIZES}>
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
              </BlockToolbar>
            </PopoverContent>
          </Popover>
        );
      })}
    </BlockToolbar>
  );
}

type Barred = Extract<
  GraphElement,
  {
    type:
      | 'angle'
      | 'arc'
      | 'circle'
      | 'point'
      | 'polygon'
      | 'sector'
      | 'segment';
  }
>;

/** The bar's buttons: 32 px with icons of 20, text buttons as wide as their
 * words. */
const BAR_SIZES =
  '[--toolbar-button:32px] [--toolbar-icon:20px] p-[3px] sm:p-[3px] sm:[--toolbar-button:32px]';
const WORDS = 'w-auto px-1.5 text-[13px]';
/** The mock's small icons: arcs at a vertex, dashes, a chevron. */
const svg = (paths: string, size = 20) =>
  `<svg aria-hidden="true" fill="none" height="${size}" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" viewBox="0 0 ${size} ${size}" width="${size}">${paths}</svg>`;
const ARC_ICONS = [
  '<path d="M3 16h14M3 16l9-11"/><path d="M9 16a6 6 0 0 0-2.2-4.6"/>',
  '<path d="M3 16h14M3 16l9-11"/><path d="M8 16a5 5 0 0 0-1.8-3.8M11 16a8 8 0 0 0-2.9-6.2"/>',
  '<path d="M3 16h14M3 16l9-11"/><path d="M7 16a4 4 0 0 0-1.5-3M10 16a7 7 0 0 0-2.5-5.4M13 16a10 10 0 0 0-3.6-7.7"/>',
];
const DASHES = '<path d="M3 10h3M9 10h3M15 10h2"/>';
const CHEVRON = '<path d="M2 4l4 4 4-4"/>';
const Glyph = ({ paths, size }: { paths: string; size?: number }) => (
  <span
    aria-hidden
    className="contents"
    dangerouslySetInnerHTML={{ __html: svg(paths, size) }}
  />
);
const Chevron = () => (
  <span className="[&_svg]:size-3!">
    <Glyph paths={CHEVRON} size={12} />
  </span>
);
const Divider = () => (
  <Separator className="mx-0.5 h-5 self-center" orientation="vertical" />
);

/** Text typed in place on the bar: a point's name or a label, written when
 * left or on Enter; Escape puts it back. */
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
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focus) field.current?.select();
  }, [focus]);
  return (
    <input
      aria-label={label}
      className="h-8 w-16 rounded-(--radius-toolbar-button) border border-line bg-transparent px-2 text-[13px] text-fg outline-none focus:border-action-accent"
      maxLength={limits.QUESTION_GRAPH_NAME_MAX}
      onBlur={() => {
        if (text !== value) onCommit(text.trim());
      }}
      onChange={(event) => setText(event.target.value)}
      onKeyDown={(event) => {
        // Kept from the editor, which would close on Escape.
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          setText(value);
          event.currentTarget.blur();
        } else if (event.key === 'Enter') event.currentTarget.blur();
      }}
      ref={field}
      type="text"
      value={text}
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
          <ToolbarButton
            active={mode !== 'none'}
            className={cn(WORDS, 'gap-1.5')}
            label={m.graph_mark_label()}
            tooltip={false}
          >
            {shown}
            <Chevron />
          </ToolbarButton>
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

/** A flag on the mark, on or off: the key is stored only while on. */
function Flag({
  children,
  label,
  mark,
  name,
  onUpdate,
  words = false,
}: {
  children: React.ReactNode;
  label: string;
  mark: Barred;
  name: 'dash' | 'dotless' | 'reflex' | 'shade';
  onUpdate: (mark: GraphElement) => void;
  words?: boolean;
}) {
  const record = mark as Record<string, unknown>;
  // Dot is on while the point is not dotless.
  const on = name === 'dotless' ? !record.dotless : Boolean(record[name]);
  const turned = name === 'dotless' ? on : !on;
  const { [name]: _, ...rest } = record;
  return (
    <ToolbarButton
      active={on}
      className={cn(words && WORDS)}
      label={label}
      onClick={() =>
        onUpdate((turned ? { ...rest, [name]: true } : rest) as GraphElement)
      }
      tooltip={!words}
    >
      {children}
    </ToolbarButton>
  );
}

/** The bar over the one selected point or construction (D1), placed by the
 * editor over the mark (`barRef`): an angle's label, arcs and Reflex; a
 * point's name and Dot; a segment's label, marks and Dashed; an arc's or
 * sector's Shade, Dashed and Swap ends; Delete on each. */
export function GraphMarkBar({
  barRef,
  mark,
  measures,
  onDelete,
  onUpdate,
  points,
}: {
  barRef: (bar: HTMLDivElement | null) => void;
  mark: GraphElement;
  measures: boolean;
  onDelete: () => void;
  onUpdate: (mark: GraphElement) => void;
  points: ReadonlyMap<string, Vec>;
}) {
  const remove = (
    <>
      <Divider />
      <ToolbarButton label={m.action_delete()} onClick={onDelete}>
        <Icon name="trash" />
      </ToolbarButton>
    </>
  );
  const dashed = (each: Barred) => (
    <Flag
      label={m.graph_mark_dashed()}
      mark={each}
      name="dash"
      onUpdate={onUpdate}
    >
      <Glyph paths={DASHES} />
    </Flag>
  );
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
          <Flag
            label={m.graph_mark_reflex()}
            mark={mark}
            name="reflex"
            onUpdate={onUpdate}
            words
          >
            {m.graph_mark_reflex()}
          </Flag>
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
          <Flag
            label={m.graph_mark_dot()}
            mark={mark}
            name="dotless"
            onUpdate={onUpdate}
            words
          >
            {m.graph_mark_dot()}
          </Flag>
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
              <ToolbarButton
                active={Boolean(mark.ticks)}
                className={cn(WORDS, 'gap-1.5')}
                label={m.graph_mark_ticks()}
              >
                | ‖
                <Chevron />
              </ToolbarButton>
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
          {dashed(mark)}
        </>
      );
      break;
    case 'arc':
    case 'sector':
      body = (
        <>
          {mark.type === 'sector' && (
            <Flag
              label={m.graph_mark_shade()}
              mark={mark}
              name="shade"
              onUpdate={onUpdate}
              words
            >
              {m.graph_mark_shade()}
            </Flag>
          )}
          {dashed(mark)}
          <ToolbarButton
            className={WORDS}
            label={m.graph_mark_swap_ends()}
            // The other way round: a minor sector becomes the major one.
            onClick={() =>
              onUpdate({ ...mark, points: [mark.points[1], mark.points[0]] })
            }
            tooltip={false}
          >
            {m.graph_mark_swap_ends()}
          </ToolbarButton>
        </>
      );
      break;
    case 'polygon':
      body = (
        <>
          <Flag
            label={m.graph_mark_shade()}
            mark={mark}
            name="shade"
            onUpdate={onUpdate}
            words
          >
            {m.graph_mark_shade()}
          </Flag>
          {dashed(mark)}
        </>
      );
      break;
    case 'circle':
      body = dashed(mark);
      break;
    default:
      return null;
  }
  return (
    <BlockToolbar
      className={cn('absolute top-0 left-0 z-10 gap-0.5', BAR_SIZES)}
      ref={barRef}
    >
      {body}
      {remove}
    </BlockToolbar>
  );
}
