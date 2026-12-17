import {
  Fragment,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useHideTodoDone, useTodoTick } from '@/api/hooks';
import type { Assignment } from '@/api/types';
import { ListTable, Td, Th } from '@/components/app/ListTable';
import type { ColumnSort } from '@/components/app/SortHeader';
import { useIsPhone } from '@/components/ui/Dialog';
import { FileIcon } from '@/components/ui/FileIcon';
import { Icon } from '@/components/ui/Icon';
import { TableContainer } from '@/components/ui/shadcn-table/TableContainer';
import {
  TableCheckbox,
  useTableSelection,
} from '@/components/ui/shadcn-table/TableSelection';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { workspaceIconUrl } from '@/lib/icon-catalog';
import type { TodoSort } from '@/lib/listSearch';
import { useMediaQuery } from '@/lib/useMediaQuery';
import { dateLabel, dueText } from './assignmentText';
import {
  handedInText,
  rowHeading,
  TodoCheckDialog,
  TodoDialog,
  TodoRemoveDialog,
  waitingText,
} from './TodoDialog';
import {
  assignmentFileIcon,
  gradesOnly,
  submissionsText,
  WorkChip,
} from './todoParts';
import { isPlainTask, type TodoRow, type TodoTableSection } from './todoRows';

const keyOf = (row: TodoRow) =>
  `${row.approval ? 'approve' : 'work'}:${row.a.id}`;

/** Whether a mark can change it. Answers waiting can be ticked off even once
 * the quiz has closed, which is when most wait. Otherwise a closed one can't
 * change, and on Done a plain task's tick or a tick by hand can be undone, a
 * submission can't. */
function canTick(row: TodoRow, doneTab: boolean) {
  const { a } = row;
  if (row.approval) return !doneTab;
  if (a.closed) return false;
  if (doneTab) return a.mine?.done ? isPlainTask(a) : !!a.mine?.checkedOff;
  return isPlainTask(a) || !a.mine?.done;
}

/** The Details column: answers waiting, a quiz's mark, time limit or that it
 * runs, Not handed in when ticked by hand, else a task's first file. */
function Details({ doneTab, row }: { doneTab: boolean; row: TodoRow }) {
  const { a } = row;
  const done = !!a.mine?.done;
  let text: string | null = null;
  let tone: 'warn' | 'ok' | undefined;
  if (row.approval) {
    text = gradesOnly(a)
      ? submissionsText(a.manage?.toGrade ?? 0)
      : waitingText(a.manage?.toApprove ?? 0);
    tone = 'warn';
  } else if (done && (!isPlainTask(a) || a.mine?.mark !== undefined)) {
    // A graded Assignment ticked off reads its grade too (Epo 2026-11-14).
    text = handedInText(a);
    tone = a.mine?.mark === undefined ? undefined : 'ok';
  } else if (doneTab && !done) {
    text =
      a.kind === 'marked' ? m.todo_not_submitted() : m.assignment_not_done();
  } else if (!isPlainTask(a) && a.mine?.checkedOff) {
    text = m.todo_not_submitted();
    tone = 'warn';
  } else if (a.mine?.runningAttemptId) {
    text = m.todo_in_progress();
  } else if (a.kind === 'marked' && a.timeLimitMin) {
    text = m.assignment_minutes_short({ count: a.timeLimitMin });
  }
  if (text)
    return (
      <span
        className={cn(
          't-meta',
          tone === 'warn' && 'font-semibold text-tint-warning-fg',
          tone === 'ok' && 'font-semibold text-tint-success-fg'
        )}
      >
        {text}
      </span>
    );
  const file = a.files[0];
  if (!file) return null;
  return (
    <span className="t-meta inline-flex min-w-0 max-w-full items-center gap-1.5">
      <FileIcon className="size-3.5 shrink-0" name={assignmentFileIcon(file)} />
      {/* Down 1px onto the icon's centre, as the workspace panel's rows. */}
      <span className="translate-y-px truncate">{file.name}</span>
      {a.files.length > 1 && (
        <span className="shrink-0 translate-y-px text-fg-muted">
          +{a.files.length - 1}
        </span>
      )}
    </span>
  );
}

/** The Due column, or on Done its Done on: the day it was done or ticked off,
 * else "Closed" and the day it closed. */
function DueCell({ a, doneTab }: { a: Assignment; doneTab: boolean }) {
  if (doneTab) {
    const at = a.mine?.doneAt ?? a.mine?.checkedAt;
    if (at) return <span className="t-meta">{dateLabel(at)}</span>;
    return a.closedAt ? (
      <span className="t-meta text-fg-muted">
        {m.todo_closed_on({ date: dateLabel(a.closedAt) })}
      </span>
    ) : null;
  }
  // Every date reads alike; only No due date is quieter.
  return (
    <span className={cn('t-meta', !a.dueAt && 'text-fg-muted')}>
      {dueText(a.dueAt, false)}
    </span>
  );
}

function RowTitle({ row }: { row: TodoRow }) {
  const { a } = row;
  // A quiz is named by its chip; an Assignment by its title.
  const chip =
    a.kind === 'marked' ? (
      <WorkChip title={a.title} />
    ) : (
      <span className="min-w-0 truncate">{a.title}</span>
    );
  if (row.approval)
    return (
      <>
        <span className="shrink-0">
          {gradesOnly(a) ? m.todo_grade_on() : m.dashboard_approve_on()}
        </span>
        {chip}
      </>
    );
  if (a.kind === 'marked') return chip;
  return <span className="min-w-0 truncate">{a.title}</span>;
}

const needsAsking = (row: TodoRow) => row.approval || !isPlainTask(row.a);

/**
 * The To do page's ticks and selection (Epo 2026-11-10). A row's box selects
 * it; the toolbar's selection bar then marks the picked rows done or not done.
 * A plain task's tick is its done; a quiz's, a hand-in's or the answers
 * waiting asks first and only clears To do. A tick shows at once and holds
 * until To do has reread it. A list that shows its done rows too
 * (`keepTicked`, the Dashboard's Show done) keeps a marked row in place.
 */
export function useTodoTicks(
  sections: TodoTableSection[],
  doneTab: boolean,
  { keepTicked = false }: { keepTicked?: boolean } = {}
) {
  const { mutateAsync } = useTodoTick();
  const { mutateAsync: hide } = useHideTodoDone();
  const [pending, setPending] = useState<Record<string, boolean>>({});
  /** Deleted off Done: gone at once, held until To do has reread. */
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());
  const [removeAsking, setRemoveAsking] = useState<TodoRow[] | null>(null);
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [asking, setAsking] = useState<TodoRow[] | null>(null);
  const tickedOf = (row: TodoRow) => pending[keyOf(row)] ?? row.ticked;
  /** Marked one way and on its way to the other tab: it leaves at once. */
  const moving = (row: TodoRow) =>
    removing.has(keyOf(row)) ||
    (!keepTicked &&
      keyOf(row) in pending &&
      pending[keyOf(row)] !== row.ticked);
  // What the tab shows: rows on their way out are gone already.
  const all = sections.flatMap((s) => s.rows);
  const rows = all.filter((row) => !moving(row));
  const leaving = all.length - rows.length;
  const { clear, isSelected, picked, selectAll, toggle } = useTableSelection(
    rows,
    keyOf,
    (row) => !folded.has(row.a.workspaceId)
  );
  const toDone = picked.filter(
    (row) => !tickedOf(row) && canTick(row, doneTab)
  );
  const toUndo = picked.filter((row) => tickedOf(row) && canTick(row, doneTab));

  /** Sends the rows' ticks as one call. They leave at once and hold until To
   * do has reread; each call clears its own rows, since a second mutate()
   * would drop the first one's per-call callbacks. A failure has shown its
   * toast, and its rows come back. */
  const send = (list: TodoRow[], checked: boolean) => {
    const keys = list.map(keyOf);
    setPending((p) => ({
      ...p,
      ...Object.fromEntries(keys.map((key) => [key, checked])),
    }));
    void mutateAsync(
      list.map((row) => ({
        approvals: row.approval,
        checked,
        id: row.a.id,
        task: !row.approval && isPlainTask(row.a),
        workspaceId: row.a.workspaceId,
      }))
    )
      .catch(() => undefined)
      .finally(() =>
        setPending((p) =>
          Object.fromEntries(
            Object.entries(p).filter(([key]) => !keys.includes(key))
          )
        )
      );
  };
  /** Marks rows done, asking first when any isn't a plain task. */
  const markDone = (list: TodoRow[]) => {
    if (list.some(needsAsking)) {
      setAsking(list);
      return;
    }
    send(list, true);
    clear();
  };
  return {
    allSelected: rows.length > 0 && picked.length === rows.length,
    asking,
    clear,
    confirm: () => {
      if (asking) send(asking, true);
      setAsking(null);
      clear();
    },
    count: picked.length,
    dismiss: () => setAsking(null),
    folded,
    isSelected,
    /** Rows leaving this tab, for counts that shouldn't wait for the reread. */
    leaving,
    markDone,
    markNotDone: (list: TodoRow[]) => {
      send(list, false);
      clear();
    },
    moving,
    /** Done's Delete: takes the picked rows off the caller's Done list, after
     * asking. */
    remove: () => {
      setRemoveAsking(picked);
    },
    removeAsking,
    removeConfirm: () => {
      if (!removeAsking) return;
      const keys = removeAsking.map(keyOf);
      setRemoving((r) => new Set([...r, ...keys]));
      void hide(removeAsking.map((row) => row.a.id))
        .catch(() => undefined)
        .finally(() =>
          setRemoving((r) => new Set([...r].filter((k) => !keys.includes(k))))
        );
      setRemoveAsking(null);
      clear();
    },
    removeDismiss: () => setRemoveAsking(null),
    selectAll,
    setFolded,
    tickedOf,
    toDone,
    toggle,
    toUndo,
  };
}
export type TodoTicks = ReturnType<typeof useTodoTicks>;

/**
 * The To do page's list (Epo 2026-11-10, board K): a table in Billing's style,
 * a group per class that folds, a box on every row that selects it (`ticks`)
 * and the row opening its details, with a select-all box in the header. A row
 * marked done or not done leaves for the other tab at once, and the header
 * stays over Nothing to do once none is left. Phones, and any place narrower
 * than the table, stack each row's facts under it. The Done tab shows the same
 * table, dated by when each was done, ticked off or closed. The Dashboard
 * shows its one class's rows (`single`), with no group row.
 */
export function TodoTable({
  doneTab,
  sections,
  single,
  sorting,
  ticks,
}: {
  doneTab: boolean;
  sections: TodoTableSection[];
  single?: boolean;
  sorting: ColumnSort<TodoSort>;
  ticks: TodoTicks;
}) {
  const phone = useIsPhone();
  // Narrower than the table's 680px (the Dashboard beside an open panel):
  // the stacked rows instead of a table that scrolls sideways.
  const box = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setNarrow(el.clientWidth < 680);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const stacked = phone || narrow;
  // Posted by from xl only, so the titles keep their room on a laptop; a
  // rendered column, not a hidden one, so the group rows' span matches.
  const wide = useMediaQuery('(min-width: 1280px)');
  const columns = wide ? 6 : 5;
  const [opened, setOpened] = useState<string | null>(null);
  const rows = sections.flatMap((s) =>
    s.rows.map((row) => ({ row, workspace: s.workspace }))
  );
  const find = (key: string | null) =>
    key ? rows.find(({ row }) => keyOf(row) === key) : undefined;
  const { folded, setFolded, tickedOf } = ticks;
  const visible = (section: TodoTableSection) =>
    section.rows.filter((row) => !ticks.moving(row));
  // Empty the moment its last rows are marked, not after the reread.
  const empty = sections.every((s) => visible(s).length === 0);
  const emptyText = doneTab ? m.todo_done_empty() : m.todo_empty();
  const toggleFold = (id: string) =>
    setFolded((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const tick = (row: TodoRow) => (
    <TableCheckbox
      aria-label={rowHeading(row)}
      checked={ticks.isSelected(row)}
      onChange={(checked, event) => ticks.toggle(row, checked, event)}
    />
  );
  const title = (row: TodoRow) => (
    <button
      // One line: a long title ends in an ellipsis.
      className="flex min-w-0 max-w-full items-center gap-1.5 rounded-button text-left focus-visible:outline-2 focus-visible:outline-action"
      onClick={(e) => {
        e.stopPropagation();
        setOpened(keyOf(row));
      }}
      type="button"
    >
      <RowTitle row={row} />
    </button>
  );
  const group = (section: TodoTableSection): ReactNode => {
    const { workspace } = section;
    const open = !folded.has(workspace.workspaceId);
    return (
      <h2>
        <button
          aria-expanded={open}
          className="inline-flex max-w-full items-center gap-2 rounded-button pr-1 text-left focus-visible:outline-2 focus-visible:outline-action"
          onClick={() => toggleFold(workspace.workspaceId)}
          type="button"
        >
          <Icon
            className={cn(
              'shrink-0 text-fg-muted transition-transform',
              open && 'rotate-90'
            )}
            name="chevronRight"
            size={18}
          />
          <img
            alt=""
            className="size-5.5 shrink-0 rounded-[5px] object-cover"
            height={22}
            src={workspaceIconUrl(workspace)}
            width={22}
          />
          <span className="t-subtitle truncate">{workspace.name}</span>
          {section.open !== undefined && (
            <span className="t-meta shrink-0 text-fg-muted">
              {m.todo_group_open({ count: section.open })}
            </span>
          )}
        </button>
      </h2>
    );
  };

  const openRow = find(opened);
  const dialogs = (
    <>
      {openRow && (
        <TodoDialog
          canTick={canTick(openRow.row, doneTab)}
          onClose={() => setOpened(null)}
          // The row leaves for the other tab at once, so its dialog closes.
          onTick={(checked) => {
            setOpened(null);
            if (checked) ticks.markDone([openRow.row]);
            else ticks.markNotDone([openRow.row]);
          }}
          row={openRow.row}
          ticked={tickedOf(openRow.row)}
          workspace={openRow.workspace}
        />
      )}
      {ticks.removeAsking && (
        <TodoRemoveDialog
          onClose={ticks.removeDismiss}
          onConfirm={ticks.removeConfirm}
          rows={ticks.removeAsking}
        />
      )}
      {ticks.asking && (
        <TodoCheckDialog
          onClose={ticks.dismiss}
          onConfirm={ticks.confirm}
          rows={ticks.asking}
        />
      )}
    </>
  );

  if (stacked)
    return (
      <div ref={box}>
        <ul>
          {empty && (
            <li className="t-subtitle py-20 text-center font-normal text-fg-muted">
              {emptyText}
            </li>
          )}
          {sections
            .filter((s) => visible(s).length > 0)
            .map((section) => (
              <Fragment key={section.workspace.workspaceId}>
                {!single && (
                  <li className="border-divider border-b pt-4 pb-2 pl-0.5 first:pt-1">
                    {group(section)}
                  </li>
                )}
                {!folded.has(section.workspace.workspaceId) &&
                  visible(section).map((row) => (
                    <li
                      className={cn(
                        'flex cursor-pointer items-start gap-2.5 border-divider border-b px-0.5 py-2.5',
                        ticks.isSelected(row) && 'bg-action-accent/5'
                      )}
                      key={keyOf(row)}
                      onClick={() => setOpened(keyOf(row))}
                    >
                      <span
                        className="mt-0.5 flex shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {tick(row)}
                      </span>
                      <div
                        className={cn(
                          'flex min-w-0 flex-1 flex-col gap-1',
                          // Done or closed: muted.
                          (doneTab || tickedOf(row) || row.a.closed) &&
                            'opacity-55'
                        )}
                      >
                        {title(row)}
                        <div className="t-meta flex flex-wrap items-center gap-x-2 gap-y-0.5 text-fg-secondary">
                          <DueCell a={row.a} doneTab={doneTab} />
                          <Details doneTab={doneTab} row={row} />
                        </div>
                      </div>
                    </li>
                  ))}
              </Fragment>
            ))}
        </ul>
        {dialogs}
      </div>
    );

  // Nothing to list: the words alone, no header over nothing (Epo 2026-11-13).
  if (empty)
    return (
      <div ref={box}>
        <p className="t-subtitle py-20 text-center font-normal text-fg-muted">
          {emptyText}
        </p>
        {dialogs}
      </div>
    );

  return (
    <div ref={box}>
      <TableContainer key={columns}>
        <ListTable
          className="min-w-[680px] table-fixed"
          tableId={wide ? 'todoWide' : 'todo'}
        >
          <thead>
            {/* The Study pages' header cells (Epo 2026-11-20: no icons,
                styled as Assignments'), in by the cells' own padding. */}
            <tr>
              <th className="w-8 border-divider border-b py-1.5 pr-2 pl-1.25">
                <span className="flex">
                  <TableCheckbox
                    aria-label={m.files_select_all()}
                    checked={ticks.allSelected}
                    indeterminate={ticks.count > 0 && !ticks.allSelected}
                    onChange={() =>
                      ticks.allSelected ? ticks.clear() : ticks.selectAll()
                    }
                  />
                </span>
              </th>
              <Th
                className="pl-0"
                sort={doneTab ? undefined : { sorting, value: 'title' }}
              >
                {m.todo_col_todo()}
              </Th>
              {wide && <Th className="w-40">{m.todo_fact_posted()}</Th>}
              <Th className="w-44">{m.todo_col_details()}</Th>
              {/* When it went out (Epo 2026-11-20), the To do tab's first
                  sort, newest first. */}
              <Th
                className="w-32"
                sort={doneTab ? undefined : { sorting, value: 'posted' }}
              >
                {m.assignment_col_posted()}
              </Th>
              <Th
                className="w-36 last:pr-1"
                sort={{ sorting, value: doneTab ? 'done' : 'due' }}
              >
                {doneTab ? m.todo_col_done_on() : m.todo_col_due()}
              </Th>
            </tr>
          </thead>
          <tbody>
            {sections
              .filter((s) => visible(s).length > 0)
              .map((section) => (
                <Fragment key={section.workspace.workspaceId}>
                  {!single && (
                    <tr>
                      <td
                        // In by the row boxes' 4px, so the button's focus ring isn't
                        // clipped and its chevron lines up with the boxes.
                        className="border-divider border-b pt-5 pb-2 pl-1"
                        colSpan={columns}
                      >
                        {group(section)}
                      </td>
                    </tr>
                  )}
                  {!folded.has(section.workspace.workspaceId) &&
                    visible(section).map((row) => (
                      <tr
                        className={cn(
                          'cursor-pointer hover:bg-surface-hover-bg',
                          ticks.isSelected(row) &&
                            'bg-action-accent/5 hover:bg-action-accent/10',
                          // Done reads as finished: the row is muted past its
                          // box (Epo 2026-11-10: no strike line).
                          // Closed reads apart too (Epo 2026-11-13).
                          (doneTab || tickedOf(row) || row.a.closed) &&
                            '[&>td:not(:first-child)]:opacity-55'
                        )}
                        key={keyOf(row)}
                        onClick={() => setOpened(keyOf(row))}
                      >
                        <Td
                          className="overflow-visible pr-2 first:pl-1.25"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <span className="flex">{tick(row)}</span>
                        </Td>
                        <Td className="pl-0">{title(row)}</Td>
                        {wide && (
                          <Td>
                            <span className="t-meta">{row.a.postedBy}</span>
                          </Td>
                        )}
                        <Td>
                          <Details doneTab={doneTab} row={row} />
                        </Td>
                        <Td>
                          <span className="t-meta">
                            {dateLabel(row.a.postedAt)}
                          </span>
                        </Td>
                        <Td className="last:pr-1">
                          <DueCell a={row.a} doneTab={doneTab} />
                        </Td>
                      </tr>
                    ))}
                </Fragment>
              ))}
          </tbody>
        </ListTable>
      </TableContainer>
      {dialogs}
    </div>
  );
}
