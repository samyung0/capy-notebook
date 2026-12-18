import { Link } from '@tanstack/react-router';
import { useStudyHistory } from '@/api/hooks';
import { InlineErrorState } from '@/components/app/ErrorState';
import { Button } from '@/components/ui/Button';
import { SkeletonList } from '@/components/ui/feedback';
import { m } from '@/i18n';
import { unexpectedErrorId } from '@/lib/errors';
import { dayMonth } from '../assignments/assignmentText';
import { historyParams } from '../reviewSearch';
import { HistoryRowLink, HistoryStatusText } from '../StudyHistory';
import { studyLink } from '../studyRoutes';
import { scoreText } from './practiceText';
import { ListRow } from './studyPage';

export function RecentActivity({ workspaceId }: { workspaceId: string }) {
  const { data, error, isError, isPending, refetch } = useStudyHistory(
    { ...historyParams({}), workspaceIds: [workspaceId] },
    { errorBoundary: false }
  );
  const entries =
    data?.pages[0]?.items.filter((r) => r.workspaceId === workspaceId) ?? [];
  if (!entries.length && !isPending && !isError) return null;
  // Keep newest first within each group.
  const rows = [
    ...entries.filter((r) => r.status === 'open'),
    ...entries.filter((r) => r.status !== 'open'),
  ].slice(0, 5);
  return (
    <section aria-label={m.member_recent_activity()} className="min-w-0">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
        <h2 className="t-subtitle font-bold">{m.member_recent_activity()}</h2>
        <Button asChild size="sm" variant="outline">
          <Link {...studyLink(workspaceId, 'history')}>
            {m.learning_view_history()}
          </Link>
        </Button>
      </div>
      {isPending ? (
        <SkeletonList count={2} rowHeight={56} />
      ) : isError ? (
        <InlineErrorState
          errorId={unexpectedErrorId(error)}
          message={m.practice_activity_error()}
          onRetry={() => void refetch()}
        />
      ) : (
        <ul className="mt-2 border-divider border-t">
          {rows.map((row) => (
            <ListRow
              className="relative hover:bg-surface-hover-bg"
              key={row.kind + row.id}
            >
              <div className="min-w-0 flex-1">
                <HistoryRowLink row={row} />
                <div className="t-meta mt-0.5 pl-7 text-fg-muted">
                  {dayMonth(row.at)} · <HistoryStatusText row={row} />
                </div>
              </div>
              {row.status !== 'open' && row.total > 0 && (
                <span className="shrink-0 font-semibold">{scoreText(row)}</span>
              )}
            </ListRow>
          ))}
        </ul>
      )}
    </section>
  );
}
