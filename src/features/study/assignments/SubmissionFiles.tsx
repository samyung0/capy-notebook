import { Fragment, type RefObject, useState } from 'react';
import { useDeleteSubmission, useSubmissionFiles } from '@/api/hooks';
import type { PaperFile, Submission } from '@/api/types';
import { ErrorState } from '@/components/app/ErrorState';
import { ListEnd } from '@/components/app/ListEnd';
import { ListTable, Td, Th } from '@/components/app/ListTable';
import { FilterPopover, toggleValue } from '@/components/app/ListToolbar';
import { ConfirmDialog } from '@/components/ui/Dialog';
import { FileIcon } from '@/components/ui/FileIcon';
import { SkeletonList } from '@/components/ui/feedback';
import { Icon } from '@/components/ui/Icon';
import { Menu } from '@/components/ui/Menu';
import { formatFileSize } from '@/features/files/fileUtils';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { unexpectedErrorId } from '@/lib/errors';
import { useLoadingReveal } from '@/lib/useLoadingReveal';
import { ListRow } from '../practice/studyPage';
import { dayLabel } from './assignmentText';
import { iconOf } from './HandIns';
import { SubmissionFileDialog } from './SubmissionFilePane';

const keyOf = (row: Submission) => `${row.assignmentId}:${row.memberId}`;
const fileCount = (count: number) =>
  count === 1
    ? m.submission_files_count_one()
    : m.submission_files_count({ count });

/** A class's Submission files (Epo 2026-12-02, mock 6f3U59xudsECtC9omSL56c
 * S1): its submissions with uploaded files, in the Assignments tab's table;
 * typed and drawn answers stay in Grading. Staff see every member's under
 * each assignment's heading with its total size, a member one row per
 * assignment of their own. A submission opens to list its files, a file opens
 * in the submission file viewer; staff alone delete a whole submission's
 * files, from its ⋮, into a trash no page lists. */
export function SubmissionFiles({
  manages,
  scrollRef,
  workspaceId,
}: {
  manages: boolean;
  /** The page's scroller, for the next page. */
  scrollRef: RefObject<HTMLDivElement | null>;
  workspaceId: string;
}) {
  const [assignments, setAssignments] = useState<string[]>([]);
  const [members, setMembers] = useState<string[]>([]);
  const {
    data,
    error,
    fetchNextPage,
    hasNextPage,
    isError,
    isFetchingNextPage,
    isFetchNextPageError,
    isPending,
    refetch,
  } = useSubmissionFiles(
    workspaceId,
    { assignments, members },
    { errorBoundary: false }
  );
  const revealRef = useLoadingReveal(isPending);
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [viewing, setViewing] = useState<{
    file: PaperFile;
    row: Submission;
  } | null>(null);
  // The asked row stays while the dialog closes, so its words hold.
  const [deleting, setDeleting] = useState<Submission | null>(null);
  const [asking, setAsking] = useState(false);
  const { isPending: removing, mutate: remove } =
    useDeleteSubmission(workspaceId);
  // A page loaded after someone else's change may repeat a row (an
  // assignment's newest submission moved), so each is kept once.
  const rows = [
    ...new Map(
      (data?.pages.flatMap((page) => page.items) ?? []).map((row) => [
        keyOf(row),
        row,
      ])
    ).values(),
  ];
  // The first page names every assignment and member with files.
  const choices = data?.pages[0];
  const filtered = assignments.length > 0 || members.length > 0;
  const toggle = (row: Submission) =>
    setOpened((current) => {
      const next = new Set(current);
      if (!next.delete(keyOf(row))) next.add(keyOf(row));
      return next;
    });
  // Each assignment's submissions together, in the server's order.
  const byAssignment = new Map<string, Submission[]>();
  for (const row of rows) {
    const group = byAssignment.get(row.assignmentId);
    if (group) group.push(row);
    else byAssignment.set(row.assignmentId, [row]);
  }
  const groups = [...byAssignment.values()].map((group) => ({
    first: group[0] as Submission,
    rows: group,
  }));
  const label = (row: Submission) =>
    manages ? row.memberName : row.assignmentTitle;
  const chevron = (open: boolean) => (
    <Icon
      className={cn(
        'shrink-0 text-fg-muted transition-transform',
        open && 'rotate-90'
      )}
      name="chevronRight"
      size={16}
    />
  );
  const menu = (row: Submission) => (
    <Menu
      items={[
        {
          danger: true,
          icon: 'trash',
          label: m.action_delete(),
          onClick: () => {
            setDeleting(row);
            setAsking(true);
          },
        },
      ]}
    />
  );
  const view = (row: Submission, file: PaperFile) => setViewing({ file, row });

  return (
    <>
      {/* The Assignments tab's Filter: the assignments with files, and for
          staff the members with files. */}
      <div className="mt-4 mb-1.25 flex flex-wrap items-center gap-2 md:mb-2">
        <FilterPopover
          filters={[
            {
              key: 'assignment',
              label: m.assignment_col_assignment(),
              onToggle: (value: string) =>
                setAssignments(toggleValue(assignments, value)),
              options: (choices?.assignments ?? []).map((a) => ({
                label: a.name,
                value: a.id,
              })),
              selected: assignments,
            },
            ...(manages
              ? [
                  {
                    key: 'member',
                    label: m.assignment_col_member(),
                    onToggle: (value: string) =>
                      setMembers(toggleValue(members, value)),
                    options: (choices?.members ?? []).map((a) => ({
                      label: a.name,
                      value: a.id,
                    })),
                    selected: members,
                  },
                ]
              : []),
          ]}
          onResetFilters={() => {
            setAssignments([]);
            setMembers([]);
          }}
        />
      </div>
      {isPending ? (
        <SkeletonList className="mt-6" count={5} rowHeight={40} />
      ) : isError ? (
        <ErrorState
          className="h-auto py-20"
          errorId={unexpectedErrorId(error)}
          onRetry={() => void refetch()}
          title={m.assignment_load_failed()}
          variant="panel"
        />
      ) : rows.length === 0 ? (
        <p className="t-meta mt-6 text-fg-muted">
          {filtered ? m.common_no_matches() : m.common_nothing_yet()}
        </p>
      ) : (
        <div ref={revealRef}>
          <ListTable
            className="@4xl:table hidden"
            tableId={manages ? 'submissionsStaff' : 'submissions'}
          >
            <thead>
              <tr>
                <Th>
                  {manages
                    ? m.assignment_col_member()
                    : m.assignment_col_assignment()}
                </Th>
                <Th>{m.assignment_field_files()}</Th>
                <Th>{m.common_size()}</Th>
                <Th>{m.assignment_col_submitted()}</Th>
                {manages && <Th />}
              </tr>
            </thead>
            <tbody>
              {groups.map(({ first, rows: group }) => (
                <Fragment key={first.assignmentId}>
                  {/* The assignment and its submissions' size (S1). */}
                  {manages && (
                    <tr>
                      <Td className="h-11.5 max-w-0 pt-3" colSpan={2}>
                        <h2 className="truncate font-semibold">
                          {first.assignmentTitle}
                        </h2>
                      </Td>
                      <Td className="h-11.5 pt-3 font-semibold">
                        {formatFileSize(first.assignmentBytes)}
                      </Td>
                      <Td className="h-11.5" colSpan={2} />
                    </tr>
                  )}
                  {group.map((row) => {
                    const open = opened.has(keyOf(row));
                    return (
                      <Fragment key={keyOf(row)}>
                        <tr
                          className="cursor-pointer hover:[&>td]:bg-surface-hover-bg"
                          onClick={() => toggle(row)}
                        >
                          <Td className="w-full max-w-0">
                            <button
                              aria-expanded={open}
                              className="flex min-w-0 max-w-full items-center gap-2 rounded-button text-left focus-visible:outline-2 focus-visible:outline-action"
                              onClick={(e) => {
                                e.stopPropagation();
                                toggle(row);
                              }}
                              type="button"
                            >
                              {chevron(open)}
                              <span className="truncate">{label(row)}</span>
                            </button>
                          </Td>
                          <Td muted>{fileCount(row.files.length)}</Td>
                          <Td muted>{formatFileSize(row.sizeBytes)}</Td>
                          <Td muted>{dayLabel(row.submittedAt)}</Td>
                          {manages && (
                            <Td className="w-10 text-right">
                              <span
                                className="inline-flex"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {menu(row)}
                              </span>
                            </Td>
                          )}
                        </tr>
                        {open &&
                          row.files.map((file) => (
                            <tr
                              className="cursor-pointer hover:[&>td]:bg-surface-hover-bg"
                              key={file.id}
                              onClick={() => view(row, file)}
                            >
                              <Td className="max-w-0" colSpan={2}>
                                {/* In under the label, past the chevron. */}
                                <button
                                  className="flex min-w-0 max-w-full items-center gap-2 rounded-button pl-6 text-left focus-visible:outline-2 focus-visible:outline-action"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    view(row, file);
                                  }}
                                  type="button"
                                >
                                  <FileIcon
                                    className="size-4 shrink-0"
                                    name={iconOf(file)}
                                  />
                                  <span className="truncate">{file.name}</span>
                                </button>
                              </Td>
                              <Td muted>{formatFileSize(file.sizeBytes)}</Td>
                              <Td colSpan={manages ? 2 : 1} />
                            </tr>
                          ))}
                      </Fragment>
                    );
                  })}
                </Fragment>
              ))}
            </tbody>
          </ListTable>
          {/* Phones and narrow panes: two lines per submission. */}
          <ul className="@4xl:hidden">
            {groups.map(({ first, rows: group }) => (
              <Fragment key={first.assignmentId}>
                {manages && (
                  <li className="flex items-baseline gap-3 border-divider border-b pt-4 pb-2 first:pt-1">
                    <h2 className="min-w-0 flex-1 truncate font-semibold">
                      {first.assignmentTitle}
                    </h2>
                    <span className="t-meta shrink-0 font-semibold text-fg-muted">
                      {formatFileSize(first.assignmentBytes)}
                    </span>
                  </li>
                )}
                {group.map((row) => {
                  const open = opened.has(keyOf(row));
                  return (
                    <Fragment key={keyOf(row)}>
                      <ListRow>
                        <button
                          aria-expanded={open}
                          className="flex min-w-0 flex-1 items-center gap-3 self-stretch text-left outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-inset"
                          onClick={() => toggle(row)}
                          type="button"
                        >
                          {chevron(open)}
                          <div className="min-w-0 flex-1">
                            <div className="truncate">{label(row)}</div>
                            <div className="t-meta mt-0.5 truncate text-fg-muted">
                              {[
                                fileCount(row.files.length),
                                formatFileSize(row.sizeBytes),
                                dayLabel(row.submittedAt),
                              ].join(' · ')}
                            </div>
                          </div>
                        </button>
                        {manages && menu(row)}
                      </ListRow>
                      {open &&
                        row.files.map((file) => (
                          <ListRow
                            className="min-h-11 pl-7"
                            key={file.id}
                            onOpen={() => view(row, file)}
                          >
                            <FileIcon
                              className="size-4 shrink-0"
                              name={iconOf(file)}
                            />
                            <span className="min-w-0 flex-1 truncate">
                              {file.name}
                            </span>
                            <span className="t-meta shrink-0 text-fg-muted">
                              {formatFileSize(file.sizeBytes)}
                            </span>
                          </ListRow>
                        ))}
                    </Fragment>
                  );
                })}
              </Fragment>
            ))}
          </ul>
          <ListEnd
            fetchNextPage={fetchNextPage}
            hasNextPage={hasNextPage}
            isFetchingNextPage={isFetchingNextPage}
            isFetchNextPageError={isFetchNextPageError}
            root={scrollRef}
          />
        </div>
      )}
      {viewing && (
        <SubmissionFileDialog
          file={viewing.file}
          // Staff mark where Grading does: graded work.
          marking={manages && viewing.row.graded}
          of={
            viewing.row.attemptId
              ? { attemptId: viewing.row.attemptId }
              : { handInId: viewing.row.assignmentId }
          }
          onClose={() => setViewing(null)}
        />
      )}
      <ConfirmDialog
        body={
          deleting?.files.length === 1
            ? m.submission_files_delete_body_one()
            : m.submission_files_delete_body({
                count: deleting?.files.length ?? 0,
              })
        }
        closeOnConfirm={false}
        confirmLabel={m.action_delete()}
        isSubmitting={removing}
        onClose={() => setAsking(false)}
        onConfirm={() => {
          if (deleting) remove(deleting, { onSuccess: () => setAsking(false) });
        }}
        open={asking}
        title={m.submission_files_delete_title({
          member: deleting?.memberName ?? '',
        })}
      />
    </>
  );
}
