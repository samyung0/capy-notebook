import { Link, type LinkProps, useNavigate } from '@tanstack/react-router';
import {
  type ComponentProps,
  createContext,
  type ReactElement,
  type ReactNode,
  useContext,
  useRef,
} from 'react';
import { Card } from '@/components/ui/Card';
import { CardActions } from '@/components/ui/CardActions';
import { FileIcon, type FileIconName } from '@/components/ui/FileIcon';
import { Skeleton } from '@/components/ui/feedback';
import { Highlight } from '@/components/ui/Highlight';
import { Icon } from '@/components/ui/Icon';
import type { PickContext } from '@/features/files/useFileSelection';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { iconUrl } from '@/lib/icon-catalog';
import type { ListView } from './ListToolbar';
import {
  ariaSort,
  type ColumnSort,
  SortHeader,
  sortDirection,
} from './SortHeader';
import { type Thumbnail, ThumbnailPanel } from './ThumbnailPanel';
import { WorkspaceCell } from './WorkspaceCell';

/** Grid card and list row shared by the Files, Blocks and Trash lists and the
 * Dashboard's recents.
 * Presentation only: the page owns navigation, actions and dialogs. */

/** The page's selection (useFileSelection's pickContext) for its pickable
 * items. With a mouse a click selects just that item, Cmd/Ctrl-click adds or
 * removes it, Shift-click picks a range and a double click opens; on touch a tap opens, a long press
 * selects, and while anything is selected a tap adds or removes. A context,
 * so a pick re-renders only the overlays, not every card. */
export const ItemPick = createContext<PickContext | null>(null);

const LONG_PRESS_MS = 450;
const PRESS_SLOP_PX = 10;

/** The pick-and-open button laid over a selectable item (a bank question's
 * row, which ItemCard does not draw, lays it too). */
export function PickOverlay({
  pickKey,
  label,
  link,
  onOpen,
  selected,
}: {
  pickKey: string;
  label: string;
  link?: LinkProps;
  onOpen?: () => void;
  selected: boolean;
}) {
  const selection = useContext(ItemPick);
  const navigate = useNavigate();
  const press = useRef<{
    timer?: number;
    x: number;
    y: number;
    held: boolean;
    touch: boolean;
  }>({ held: false, touch: false, x: 0, y: 0 });
  const open = () => {
    if (link) void navigate(link);
    else onOpen?.();
  };
  const release = () => window.clearTimeout(press.current.timer);
  return (
    <button
      aria-label={label}
      aria-pressed={selected}
      className="absolute inset-0 z-10 cursor-default select-none rounded-[inherit] [-webkit-touch-callout:none] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-inset"
      disabled={selection?.busy}
      onClick={(event) => {
        const { held, touch } = press.current;
        press.current.held = false;
        if (touch) {
          if (held) return;
          if (selection?.active) selection.pick(pickKey, 'toggle');
          else open();
          return;
        }
        selection?.pick(
          pickKey,
          event.shiftKey
            ? 'range'
            : event.metaKey || event.ctrlKey
              ? 'toggle'
              : 'only'
        );
      }}
      onContextMenu={(event) => {
        if (press.current.touch) event.preventDefault();
      }}
      onDoubleClick={() => {
        if (!press.current.touch) open();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        open();
      }}
      onPointerCancel={release}
      onPointerDown={(event) => {
        release();
        const touch = event.pointerType === 'touch';
        press.current = {
          held: false,
          touch,
          x: event.clientX,
          y: event.clientY,
        };
        if (!touch) return;
        press.current.timer = window.setTimeout(() => {
          press.current.held = true;
          selection?.pick(pickKey, 'toggle');
        }, LONG_PRESS_MS);
      }}
      onPointerMove={(event) => {
        const { x, y } = press.current;
        if (Math.hypot(event.clientX - x, event.clientY - y) > PRESS_SLOP_PX)
          release();
      }}
      onPointerUp={release}
      type="button"
    />
  );
}

export function ItemCard({
  view,
  icon,
  title,
  titleMatch,
  titleNote,
  twoLineTitle = false,
  iconOnMeta = false,
  byline,
  place,
  preview,
  workspace,
  workspaceIconId,
  workspaceLost = false,
  details,
  meta,
  link,
  onOpen,
  actions,
  pickKey,
  selected = false,
  thumbnail,
}: {
  view: ListView;
  /** A file kind's glyph, or another icon drawn at its size (a bank
   * question's answer type). */
  icon: FileIconName | ReactElement;
  title: string;
  /** Grid view only: the search the title matched (lower-cased), marked in
   * it (Explore). */
  titleMatch?: string;
  /** List view only: a muted note after the title (who a bank is shared
   * with, or what the caller may do with it). */
  titleNote?: string;
  /** Grid view only: the title wraps to two lines at every width and keeps
   * their height, so a row of cards still lines up (bank and bank question
   * cards, Epo 2026-12-03). */
  twoLineTitle?: boolean;
  /** Grid view only: the icon leads the bottom line, not the title (Explore's
   * cards, whose kind sits beside its count). */
  iconOnMeta?: boolean;
  /** Grid view only: a line under the bottom line (Explore's author). */
  byline?: ReactNode;
  /** The list's second column in place of the workspace (a bank's owner). */
  place?: ReactNode;
  /** Grid view only: drawn in the thumbnail's place (a bank question). */
  preview?: ReactNode;
  /** The list's column; the grid card's bottom line, before `meta`. */
  workspace?: string;
  workspaceIconId?: string;
  /** The viewer lost access to the workspace but still pays for the item. */
  workspaceLost?: boolean;
  /** Question or card count, file size. */
  details?: ReactNode;
  /** Updated, added or expiry line: the grid card's bottom line; a node
   * where it is no date (a submitted file's Feedback given). */
  meta: ReactNode;
  /** Grid view only. */
  thumbnail?: Thumbnail;
  /** Grid view only: the dashboard's cards, with a shorter thumbnail. */
  link?: LinkProps;
  /** What opening a pickable item with no link does instead (a lost-access
   * item explains itself). */
  onOpen?: () => void;
  actions?: ReactNode;
  /** Makes the item pickable under an ItemPick provider (Files, Blocks,
   * Trash); the key the page's selection knows it by. */
  pickKey?: string;
  selected?: boolean;
}) {
  // A lost workspace whose owner's account closed comes without its name.
  const workspaceLabel =
    workspaceLost && !workspace ? m.files_workspace_unavailable() : workspace;
  const pickable = pickKey !== undefined;
  const overlay = pickable && (
    <PickOverlay
      label={m.files_select_item({ name: title })}
      link={link}
      onOpen={onOpen}
      pickKey={pickKey}
      selected={selected}
    />
  );
  // A pickable item opens from its overlay, so its title is no link.
  const titleLink = pickable ? undefined : link;
  const titleOpen = pickable ? undefined : onOpen;
  if (view === 'list') {
    // A dot between the phone line's parts; desktop columns need none.
    const dot = (
      <span aria-hidden className="md:hidden">
        ·
      </span>
    );
    // From md the header's five columns; below it two lines, as To do's phone
    // rows (Epo 2026-11-26): the title, then workspace · details · time, the
    // time left out of a row too narrow for it, and the ⋮ beside both. The
    // phone groups are `md:contents`, so the desktop grid keeps the cells.
    return (
      <div
        className={cn(
          '@container/row relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 border-divider border-b py-2.5 text-sm hover:bg-surface-hover-bg md:gap-3 md:py-2',
          ITEM_LIST_COLUMNS,
          selected &&
            'bg-tint-accent-1/60 frosted:bg-solid-accent-1/25 frosted:hover:bg-solid-accent-1/25 hover:bg-tint-accent-1/60'
        )}
        data-item
        data-item-workspace={workspaceLabel || undefined}
      >
        {overlay}
        <div className="flex min-w-0 flex-col gap-1 md:contents">
          <div className="flex min-w-0 items-center gap-3.5">
            {typeof icon === 'string' ? (
              <FileIcon className="size-4 -translate-y-px" name={icon} />
            ) : (
              icon
            )}
            <Title
              className="truncate focus-visible:after:ring-inset"
              link={titleLink}
              onOpen={titleOpen}
            >
              {title}
            </Title>
            {titleNote && (
              <span className="t-meta -ml-2 min-w-0 shrink-[3] truncate text-fg-muted">
                · {titleNote}
              </span>
            )}
          </div>
          <div className="max-md:t-meta flex min-w-0 items-center gap-1.5 whitespace-nowrap max-md:pl-7.5 max-md:text-fg-muted md:contents">
            <div className="min-w-0 max-md:empty:hidden">
              {place}
              {!place && workspaceLabel && (
                <WorkspaceCell
                  className="max-md:gap-1.5 max-md:[&>img]:size-4 max-md:[&>span]:line-clamp-1"
                  iconId={workspaceIconId}
                  lost={workspaceLost}
                  name={workspaceLabel}
                />
              )}
            </div>
            {(place || workspaceLabel) && details && dot}
            <p className="shrink-0">{details}</p>
            <div className="contents max-md:@max-[340px]/row:hidden">
              {(place || workspaceLabel || details) && meta && dot}
              <p className="shrink-0">{meta}</p>
            </div>
          </div>
        </div>
        <div className="relative z-10 -my-2 flex justify-self-end">
          {actions}
        </div>
      </div>
    );
  }
  // Borderless card: the thumbnail with its ⋮ over the top right corner,
  // then the title and the hint. From `sm`
  // one-line titles keep every card in a row the same height; narrower
  // cards wrap the title to two lines and drop the workspace. A
  // `twoLineTitle` card wraps at every width into a two-line box.
  const glyph =
    typeof icon === 'string' ? (
      <FileIcon
        className={cn(
          'size-4.5 shrink-0 -translate-y-0.5',
          !twoLineTitle && 'sm:-translate-y-px'
        )}
        name={icon}
      />
    ) : (
      icon
    );
  return (
    <Card
      className={cn(
        // Phones drop the padding that frames the hover background.
        '@container group/card relative gap-0 p-0 hover:bg-item-hover sm:p-1.5',
        selected &&
          'bg-tint-accent-1/60 frosted:bg-solid-accent-1/25 frosted:hover:bg-solid-accent-1/25 hover:bg-tint-accent-1/60'
      )}
      data-item
      data-item-workspace={workspaceLabel || undefined}
      radius="button"
      theme="transparent"
    >
      {overlay}
      <div className="relative">
        {preview ??
          (typeof icon === 'string' && (
            <ThumbnailPanel icon={icon} {...thumbnail} />
          ))}
        {actions ? (
          <CardActions className="top-2 right-2">{actions}</CardActions>
        ) : null}
      </div>
      {/* The file's and workspace's icons are the same size and gap, so the
          title and the workspace name start at one edge. */}
      <div
        className={cn(
          'box-content flex min-w-0 items-start gap-1.5 px-1.5 pt-2.5',
          !twoLineTitle && 'sm:h-5 sm:items-center'
        )}
      >
        {!iconOnMeta && glyph}
        <Title
          className={cn(
            'line-clamp-2 min-w-0 flex-1 break-words font-semibold @min-[200px]:text-[14.5px] text-[13.5px] leading-tight after:rounded-button',
            twoLineTitle ? 'min-h-[2lh]' : 'sm:line-clamp-none sm:truncate'
          )}
          link={titleLink}
          onOpen={titleOpen}
        >
          {titleMatch ? (
            <Highlight mark needle={titleMatch} text={title} />
          ) : (
            title
          )}
        </Title>
      </div>
      {/* A fixed-height line, so cards with and without a workspace match;
          it follows the title, so a one-line title beside a wrapped one
          leaves its gap at the card's foot instead of above the date. */}
      <div className="box-content flex h-5 min-w-0 items-center gap-1.5 px-1.5 pt-1.5 pb-1 text-[13px] text-fg">
        {iconOnMeta && glyph}
        {workspaceLabel && (
          <span
            className={cn(
              'hidden min-w-0 items-center gap-1.5 sm:flex',
              workspaceLost && 'flex text-tint-error-fg'
            )}
            title={workspaceLost ? m.files_lost_access() : undefined}
          >
            {workspaceLost ? (
              <Icon
                className="size-4.5 shrink-0 -translate-y-px"
                name="error"
              />
            ) : (
              workspaceIconId && (
                <img
                  alt=""
                  className="size-4.5 shrink-0 -translate-y-px rounded-[4px]"
                  height={18}
                  src={iconUrl(workspaceIconId)}
                  width={18}
                />
              )
            )}
            <span className="min-w-0 truncate font-semibold @min-[200px]:text-[14.5px] text-[13.5px] leading-tight">
              {workspaceLabel}
            </span>
            <span aria-hidden className="shrink-0">
              ·
            </span>
          </span>
        )}
        <span
          className={cn(
            'whitespace-nowrap text-fg-muted',
            // Beside a workspace the date keeps its room; alone it may clip.
            workspaceLabel ? 'shrink-0' : 'min-w-0 truncate'
          )}
        >
          {meta}
        </span>
      </div>
      {byline && (
        <div className="box-content flex h-5 min-w-0 items-center gap-1.5 px-1.5 pt-1 pb-1 @min-[200px]:text-[13.5px] text-[13px]">
          {byline}
        </div>
      )}
    </Card>
  );
}

// Above the thumbnail (positioned, later in the card), under the ⋯.
const STRETCHED =
  'after:absolute after:inset-0 after:z-1 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-action';

/** The link, or `onOpen`'s button (a file opened in place), stretches over
 * the whole card through its ::after. */
function Title({
  link,
  onOpen,
  className,
  children,
}: {
  link?: LinkProps;
  onOpen?: () => void;
  className: string;
  children: ReactNode;
}) {
  if (link)
    return (
      <Link {...link} className={cn(className, STRETCHED)}>
        {children}
      </Link>
    );
  if (onOpen)
    return (
      <button
        className={cn(className, 'text-left', STRETCHED)}
        onClick={onOpen}
        type="button"
      >
        {children}
      </button>
    );
  return <p className={className}>{children}</p>;
}

/** The list's five columns from md, its header's and every row's: name,
 * workspace, details, date, actions. A row is 36px there, as the Study
 * tables' (Epo 2026-11-13, 2026-11-26). */
export const ITEM_LIST_COLUMNS =
  'md:grid-cols-[minmax(200px,2.4fr)_minmax(160px,2fr)_1.5fr_1fr_40px]';

/** A list column's label, or a label that sorts the list by `sort`. */
export type ItemColumn<S extends string> = string | { label: string; sort: S };

/** Grid, or a list in Billing's table design (muted header, divider rows,
 * full width) with a header row for the four text columns; the fifth column
 * holds the actions. With `sorting` the columns that name a sort order the
 * list from the header (only from md, where it shows). */
export function ItemList<S extends string = string>({
  view,
  columns,
  sorting,
  children,
}: {
  view: ListView;
  columns: [ItemColumn<S>, ItemColumn<S>, ItemColumn<S>, ItemColumn<S>];
  sorting?: ColumnSort<S>;
  children: ReactNode;
}) {
  if (view === 'grid') return <ItemGrid>{children}</ItemGrid>;
  return (
    <div>
      <div
        className={cn(
          // The Study tables' header (`Th`): muted semibold, 6px above and
          // below (Epo 2026-11-26).
          't-meta hidden border-divider border-b py-1.5 font-semibold text-fg-muted md:grid md:items-center md:gap-3',
          ITEM_LIST_COLUMNS
        )}
      >
        {columns.map((column) =>
          typeof column === 'string' || !sorting ? (
            <div key={typeof column === 'string' ? column : column.label}>
              {typeof column === 'string' ? column : column.label}
            </div>
          ) : (
            <div
              aria-sort={ariaSort(sortDirection(sorting, column.sort))}
              className="min-w-0"
              key={column.label}
              role="columnheader"
            >
              <SortHeader
                label={column.label}
                sorting={sorting}
                value={column.sort}
              />
            </div>
          )
        )}
        <div />
      </div>
      {children}
    </div>
  );
}

/** The card grid: as many columns as fit at 140px (two on a 360px phone),
 * growing to 200px from `sm` and 240px from `xl`; each card at most 320px
 * wide and centred in a column that grows past that. */
export function ItemGrid({ className, ...rest }: ComponentProps<'div'>) {
  // By the grid's own width, so a narrow pane reads like a phone: one column
  // under 280px, two with a tighter gap up to 440px (a 360px phone), then
  // cards of at least 200px, and 240px from 1008px, where both minimums give
  // four columns, so widening never drops one.
  return (
    <div className="@container/items w-full">
      <div
        className={cn(
          'grid w-full @min-[1008px]/items:grid-cols-[repeat(auto-fill,minmax(240px,1fr))] @min-[280px]/items:grid-cols-2 @min-[440px]/items:grid-cols-[repeat(auto-fill,minmax(200px,1fr))] grid-cols-1 @min-[440px]/items:gap-4 gap-3 [&>*]:w-full [&>*]:max-w-80 [&>*]:justify-self-center',
          className
        )}
        {...rest}
      />
    </div>
  );
}

/** Loading cards the size of the real ones, so the grid does not shift
 * when rows arrive. */
export function ItemSkeletonGrid({
  count,
  className,
}: {
  count: number;
  className?: string;
}) {
  return (
    <ItemGrid aria-label={m.a11y_loading()} className={className} role="status">
      {Array.from({ length: count }, (_, i) => (
        <div className="@container sm:p-1.5" key={i}>
          <Skeleton className="aspect-[16/11] rounded-[calc(var(--radius-tile)-1px)]" />
          <div className="box-content flex h-5 items-center gap-2 px-1.5 pt-2.5">
            <Skeleton className="size-4 shrink-0" />
            <Skeleton className="h-3.5 w-2/3" />
          </div>
          <div className="box-content flex h-5 items-center px-1.5 pt-1.5 pb-1">
            <Skeleton className="h-3.5 w-1/2" />
          </div>
        </div>
      ))}
    </ItemGrid>
  );
}
