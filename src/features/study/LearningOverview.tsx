import { useNavigate } from '@tanstack/react-router';
import { type ReactNode, useEffect, useState } from 'react';
import { useContinue, useLearningOverview } from '@/api/hooks';
import type { LearningRow, LearningWorkspace } from '@/api/types';
import { QueryPausedState } from '@/components/app/QueryPausedState';
import { Button } from '@/components/ui/Button';
import { FileIcon } from '@/components/ui/FileIcon';
import { SkeletonList } from '@/components/ui/feedback';
import { UnderlineLink } from '@/components/ui/UnderlineLink';
import { relativeTime } from '@/features/materials/MaterialListCard';
import { InkBook } from '@/features/workspace/WorkspaceEmpty';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { materialIconName } from '@/lib/fileIcons';
import { workspaceIconUrl } from '@/lib/icon-catalog';
import { waitsForConnection } from '@/lib/online';
import { useLoadingReveal } from '@/lib/useLoadingReveal';
import { ContinueList } from './ContinueCards';
import { questionsLabel } from './practice/practiceText';
import { groupName, itemCount, reviewReason } from './reviewText';
import { StudyDay, StudyShelf } from './StudyShelf';
import { studyLink } from './studyRoutes';
import { bookStyles, studyWeek } from './studyWeek';
import { LabelChip } from './topicLabels';

function useToday() {
  const [today, setToday] = useState(() => new Date());
  useEffect(() => {
    const midnight = new Date(today);
    midnight.setHours(24, 0, 0, 0);
    const timer = window.setTimeout(
      () => setToday(new Date()),
      midnight.getTime() - Date.now()
    );
    return () => window.clearTimeout(timer);
  }, [today]);
  return today;
}

export function LearningOverviewTab() {
  const {
    data,
    fetchStatus,
    isLoading: overviewLoading,
  } = useLearningOverview();
  const today = useToday();
  const [filter, setFilter] = useState<string>();
  const [dayKey, setDay] = useState<string>();
  const { data: continuing = [], isLoading: continueLoading } = useContinue();
  const isLoading = overviewLoading || continueLoading;
  const revealRef = useLoadingReveal(isLoading);
  const navigate = useNavigate();
  if (waitsForConnection(fetchStatus, data)) return <QueryPausedState />;
  if (isLoading) return <SkeletonList count={5} rowHeight={72} />;
  if (!data) return null;
  const openWorkspace = (workspaceId: string) =>
    navigate({ params: { workspaceId }, to: '/workspaces/$workspaceId' });
  if (
    !continuing.length &&
    !data.next.length &&
    !data.workspaces.length &&
    !data.teaches.length
  )
    return (
      <div
        className="flex flex-col items-center gap-4 py-16 text-center"
        ref={revealRef}
      >
        <InkBook />
        <p className="t-subtitle">{m.review_no_quizzes()}</p>
        <Button onClick={() => navigate({ to: '/' })} variant="outline">
          {m.learning_go_workspaces()}
        </Button>
      </div>
    );
  const week = studyWeek(data.workspaces, today);
  const activeIds = new Set(
    week.flatMap((day) => day.books.map((b) => b.workspaceId))
  );
  const active = data.workspaces.filter((w) => activeIds.has(w.workspaceId));
  const selected = active.find((ws) => ws.workspaceId === filter);
  const days = selected
    ? week.map((day) => ({
        ...day,
        books: day.books.filter((b) => b.workspaceId === selected.workspaceId),
      }))
    : week;
  const detail = days.find((day) => day.date.toDateString() === dayKey);
  const styles = bookStyles(data.workspaces);
  const rows = continuing.filter(
    (r) => !selected || r.workspaceId === selected.workspaceId
  );
  const next = data.next.filter(
    (row) =>
      (!selected || row.workspaceId === selected.workspaceId) &&
      !(
        row.materialId &&
        continuing.some((r) => r.materialId === row.materialId)
      )
  );
  const showShelf = data.workspaces.length > 0;
  return (
    <div className="flex flex-col gap-6" ref={revealRef}>
      <div
        className={cn(
          'grid gap-6',
          showShelf &&
            (rows.length > 0 || detail || selected) &&
            'md:grid-cols-[minmax(0,1.55fr)_minmax(285px,1fr)] md:gap-9 xl:gap-12'
        )}
      >
        {showShelf && (
          <StudyShelf
            dayKey={detail ? dayKey : undefined}
            days={days}
            onDay={setDay}
            onWorkspace={(id) => {
              setFilter(id);
              setDay(undefined);
            }}
            selected={selected?.workspaceId}
            styles={styles}
            workspaces={active}
          />
        )}
        {detail ? (
          <StudyDay
            day={detail}
            onClose={() => setDay(undefined)}
            styles={styles}
            workspaces={active}
          />
        ) : selected && !rows.length ? (
          <section>
            <h2 className="t-subtitle font-bold">{selected.name}</h2>
            <p className="t-meta mt-2 text-fg-secondary">
              {m.learning_items_done({
                done: selected.tried,
                items: selected.items,
              })}
            </p>
            <div className="my-3 flex flex-wrap gap-1">
              {selected.labels.map((l) => (
                <LabelChip count={l.count} key={l.label} label={l.label} />
              ))}
            </div>
            <Button
              onClick={() =>
                navigate({
                  search: { tab: 'history', workspace: selected.workspaceId },
                  to: '/learning',
                })
              }
              size="sm"
              variant="outline"
            >
              {m.learning_view_history()}
            </Button>
          </section>
        ) : (
          <ContinueList rows={rows} selected={selected?.workspaceId} />
        )}
      </div>
      {(next.length > 0 || selected) && (
        <section>
          <div className="mb-2 flex items-center justify-between gap-2">
            <h2 className="t-subtitle font-bold">{m.learning_suggested()}</h2>
            {selected ? (
              <Button
                onClick={() => setFilter(undefined)}
                size="sm"
                variant="outline"
              >
                {m.learning_all()}
              </Button>
            ) : (
              <UnderlineLink
                noArrow
                onClick={() =>
                  navigate({ search: { tab: 'study' }, to: '/settings' })
                }
              >
                {m.review_preferences()}
              </UnderlineLink>
            )}
          </div>
          {next.map((row) => (
            <NextRow key={rowKey(row)} row={row} />
          ))}
          {!next.length && selected && (
            <Button
              onClick={() =>
                navigate(studyLink(selected.workspaceId, 'practice'))
              }
              size="sm"
              variant="outline"
            >
              {m.learning_practice_here()}
            </Button>
          )}
        </section>
      )}
      {data.workspaces.length > 0 && (
        <section>
          <h2 className="t-subtitle mb-1 font-bold">
            {m.learning_workspaces()}
          </h2>
          <div
            aria-hidden
            className={cn(
              WORKSPACE_GRID,
              't-meta -mx-2 hidden w-[calc(100%+1rem)] gap-x-3.5 px-2 py-1.5 font-semibold text-fg-muted md:grid'
            )}
          >
            <span className="col-start-4">{m.learning_col_progress()}</span>
            <span>{m.learning_col_last_practised()}</span>
          </div>
          {data.workspaces.map((ws) => (
            <WorkspaceRow
              key={ws.workspaceId}
              onOpen={() => openWorkspace(ws.workspaceId)}
              ws={ws}
            />
          ))}
        </section>
      )}
      {data.teaches.length > 0 && (
        <section>
          <h2 className="t-subtitle mb-1 font-bold">
            {m.learning_your_classes()}
          </h2>
          {data.teaches.map((ws) => (
            <RowButton
              className="grid-cols-[32px_minmax(0,1fr)_auto] items-center"
              key={ws.workspaceId}
              onClick={() => navigate(studyLink(ws.workspaceId, 'summary'))}
            >
              <WorkspaceIcon
                iconId={ws.iconId}
                iconImageUrl={ws.iconImageUrl}
              />
              <span className="truncate font-semibold">{ws.name}</span>
              <span className="t-meta text-fg-secondary">
                {ws.members === 1
                  ? m.workspace_members_one()
                  : m.workspace_members_count({ count: ws.members })}
              </span>
            </RowButton>
          ))}
        </section>
      )}
    </div>
  );
}

const rowKey = (r: LearningRow) =>
  [
    r.kind,
    r.materialId ?? r.workspaceId,
    r.suggestion?.group,
    r.suggestion?.topicId,
  ].join('/');

/** A whole row is the link: it hovers as one, square, bleeding past the
 * dividers as the Review tab's rows did. */
function RowButton({
  children,
  className,
  onClick,
}: {
  children: ReactNode;
  className?: string;
  onClick: () => void;
}) {
  return (
    <button
      className={cn(
        '-mx-2 grid w-[calc(100%+1rem)] gap-x-3.5 border-divider border-t px-2 py-2.5 text-left hover:bg-surface-hover-bg focus-visible:outline-2 focus-visible:outline-action',
        className
      )}
      onClick={onClick}
      type="button"
    >
      {children}
    </button>
  );
}

function WorkspaceIcon({
  className,
  iconId,
  iconImageUrl,
}: {
  className?: string;
  iconId: string;
  iconImageUrl?: string;
}) {
  return (
    <img
      alt=""
      className={cn('size-8 rounded-button object-cover', className)}
      height={32}
      src={workspaceIconUrl({ iconId, iconImageUrl })}
      width={32}
    />
  );
}

/** What the row is: a quiz or set by its file icon, a review by its
 * workspace's icon (Epo 2026-11-12). */
function RowIcon({ row }: { row: LearningRow }) {
  if (row.kind === 'start')
    return (
      <FileIcon
        className="mt-px size-5 shrink-0"
        name={materialIconName(
          row.materialKind === 'flashcards' ? 'flashcards' : 'quiz'
        )}
      />
    );
  return (
    <img
      alt=""
      className="mt-px size-5 shrink-0 rounded-[5px] object-cover"
      height={20}
      src={workspaceIconUrl(row)}
      width={20}
    />
  );
}

function NextRow({ row }: { row: LearningRow }) {
  const navigate = useNavigate();
  const { suggestion: s, workspaceName, workspaceId } = row;
  function open() {
    // The start dialog over the workspace's Practice, as on its Dashboard.
    if (s)
      return navigate(
        studyLink(workspaceId, 'practice', {
          group: s.group,
          reviewMode: s.mode,
          topicId: s.topicId,
        })
      );
    if (row.materialKind === 'flashcards')
      return navigate({
        params: { flashcardSetId: row.materialId ?? '' },
        to: '/flashcards/$flashcardSetId',
      });
    return navigate({
      params: { quizId: row.materialId ?? '' },
      to: '/quizzes/$quizId/attempt',
    });
  }
  const group = groupName(s?.group ?? 'workspace', s?.topicName);
  // A review of the whole workspace is named after it: "Biology 101 review".
  const title =
    row.title ||
    group ||
    m.learning_workspace_review({ workspace: workspaceName });
  const ownReview = !(row.title || group);
  return (
    <RowButton
      className="grid-cols-[20px_minmax(0,1fr)] items-center"
      onClick={open}
    >
      <RowIcon row={row} />
      <span className="min-w-0">
        <span className="flex min-w-0 flex-col sm:flex-row sm:flex-wrap sm:items-baseline sm:gap-x-2">
          <span className="truncate font-semibold">{title}</span>
          {!ownReview && (
            <span className="t-meta truncate text-fg-secondary">
              {workspaceName}
            </span>
          )}
        </span>
        <span className="t-meta text-fg-secondary">
          {row.kind === 'start' &&
            `${m.learning_not_done()} · ${
              row.materialKind === 'flashcards'
                ? row.total === 1
                  ? m.learning_cards_one()
                  : m.learning_cards({ count: row.total })
                : questionsLabel(row.total)
            }`}
          {s && reviewReason(s)}
        </span>
        {s && (
          <span className="t-meta text-fg-muted"> · {itemCount(s.items)}</span>
        )}
      </span>
    </RowButton>
  );
}

/** The Workspaces columns from md: icon, name, labels, items done, when. */
const WORKSPACE_GRID = 'md:grid-cols-[32px_200px_minmax(0,1fr)_150px_110px]';

function WorkspaceRow({
  onOpen,
  ws,
}: {
  onOpen: () => void;
  ws: LearningWorkspace;
}) {
  const done = m.learning_items_done({ done: ws.tried, items: ws.items });
  const notStarted = ws.labels.every((l) => l.label === 'not_started');
  const when = ws.lastPractisedAt ? relativeTime(ws.lastPractisedAt) : '';
  return (
    <RowButton
      className={cn(
        'grid-cols-[32px_minmax(0,1fr)] items-start md:items-center',
        WORKSPACE_GRID
      )}
      onClick={onOpen}
    >
      {/* Phones stack name, labels and count beside it: spanning their rows,
          the 32px icon leaves the name's row its own height. */}
      <WorkspaceIcon
        className="row-span-3 md:row-span-1"
        iconId={ws.iconId}
        iconImageUrl={ws.iconImageUrl}
      />
      <span className="flex min-w-0 items-baseline justify-between gap-2 md:contents">
        <span className="truncate font-semibold md:self-center">{ws.name}</span>
        {when && (
          <span className="t-meta shrink-0 text-fg-muted md:hidden">
            {when}
          </span>
        )}
      </span>
      <span
        className={cn(
          'col-start-2 mt-1 flex flex-wrap gap-1 md:col-start-auto md:mt-0',
          notStarted && 'hidden md:flex'
        )}
      >
        {ws.labels.map((l) => (
          <LabelChip count={l.count} key={l.label} label={l.label} />
        ))}
      </span>
      <span className="t-meta col-start-2 mt-1 whitespace-nowrap text-fg-secondary md:col-start-auto md:mt-0">
        {notStarted && (
          <span className="md:hidden">{`${m.learning_not_started()} · `}</span>
        )}
        {done}
      </span>
      <span className="t-meta hidden text-fg-muted md:block">{when}</span>
    </RowButton>
  );
}
