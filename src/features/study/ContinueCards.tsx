import { useNavigate } from '@tanstack/react-router';
import { useContinue, useHideContinue, useMe } from '@/api/hooks';
import type { HistoryRow } from '@/api/types';
import { CardActions } from '@/components/ui/CardActions';
import { FileIcon } from '@/components/ui/FileIcon';
import { Icon } from '@/components/ui/Icon';
import { Menu } from '@/components/ui/Menu';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { UnderlineLink } from '@/components/ui/UnderlineLink';
import { relativeTime } from '@/features/materials/MaterialListCard';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { materialIconName } from '@/lib/fileIcons';
import { PREF_KEYS, writePref } from '@/lib/localPrefs';
import { ContinueLink } from './ContinueLink';
import { groupName } from './reviewText';
import { studyLink } from './studyRoutes';

const CONTINUE_SHOWN = 3;

/** Continue (Epo 2026-11-13, board B): up to three revisions and tries left
 * partway within the week, newest first, across workspaces or in
 * `workspaceId`'s Dashboard. Hidden while there are none. */
export function ContinueCards({ workspaceId }: { workspaceId: string }) {
  const { data: rows = [] } = useContinue(workspaceId);
  return <ContinueList rows={rows} workspaceId={workspaceId} />;
}

export function ContinueList({
  rows,
  workspaceId,
  selected,
}: {
  rows: HistoryRow[];
  workspaceId?: string;
  selected?: string;
}) {
  const navigate = useNavigate();
  if (!rows.length) return null;
  return (
    <section className="min-w-0">
      <div className="mb-2 flex items-center justify-between gap-4">
        <h2 className={cn('t-subtitle', !workspaceId && 'font-bold')}>
          {m.continue_title()}
        </h2>
        {/* Everything in progress, Continue's removed and older ones too: the
            account's History, or the workspace Study's. */}
        <UnderlineLink
          noArrow
          onClick={() =>
            workspaceId
              ? navigate(studyLink(workspaceId, 'history', { status: 'open' }))
              : navigate({
                  search: {
                    status: 'open',
                    tab: 'history',
                    workspace: selected,
                  },
                  to: '/learning',
                })
          }
        >
          {m.action_see_all()}
        </UnderlineLink>
      </div>
      <div
        className={cn(
          'grid',
          workspaceId ? 'gap-3 sm:grid-cols-2 lg:grid-cols-3' : 'gap-1'
        )}
      >
        {/* The server sends spares: a removed card's place fills at once. */}
        {rows.slice(0, CONTINUE_SHOWN).map((row) => (
          <ContinueCard
            compact={!workspaceId}
            key={`${row.kind}-${row.id}`}
            row={row}
          />
        ))}
      </div>
    </section>
  );
}

function ContinueCard({
  row: r,
  compact,
}: {
  row: HistoryRow;
  compact: boolean;
}) {
  const navigate = useNavigate();
  const { data: me } = useMe();
  const { mutate: hide } = useHideContinue();
  const materialId = r.materialId ?? '';
  const workspaceId = r.workspaceId ?? '';
  const group = r.group ?? 'workspace';
  // A topic gone since leaves nothing to begin again.
  const restartable = r.kind !== 'revision' || group !== 'topic' || !!r.topicId;
  function startOver() {
    hide(r);
    if (r.kind === 'revision')
      return navigate({
        params: { workspaceId },
        search: { from: 'review' as const, group, topicId: r.topicId },
        to: '/learning/review/$workspaceId',
      });
    if (r.kind === 'quiz') {
      writePref(PREF_KEYS.quizAttempt('account', materialId), '');
      return navigate({
        params: { quizId: materialId },
        to: '/quizzes/$quizId/attempt',
      });
    }
    if (me) writePref(PREF_KEYS.flashcardRun(me.id, materialId), null);
    return navigate({
      params: { flashcardSetId: materialId },
      to: '/flashcards/$flashcardSetId',
    });
  }
  const title =
    r.kind === 'revision'
      ? m.learning_workspace_review({
          workspace:
            group === 'workspace'
              ? r.workspaceName
              : groupName(group, r.topics[0]),
        })
      : r.name;
  const progress = { answered: r.answered, total: r.items };
  const actions = (
    <CardActions
      className={compact ? 'top-1/2 right-2 -translate-y-1/2' : 'top-2 right-2'}
    >
      <Menu
        items={[
          { label: m.continue_remove(), onClick: () => hide(r) },
          ...(restartable
            ? [{ label: m.continue_start_over(), onClick: startOver }]
            : []),
        ]}
      />
    </CardActions>
  );
  const text =
    r.kind === 'quiz'
      ? m.continue_checked(progress)
      : r.kind === 'flashcards'
        ? m.continue_cards(progress)
        : m.continue_answered(progress);
  const link = (
    <ContinueLink
      className="truncate font-semibold after:absolute after:inset-0 after:rounded-[inherit] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-action"
      row={r}
    >
      {title}
    </ContinueLink>
  );
  if (compact)
    return (
      <div className="group/card relative flex min-w-0 items-center gap-3 rounded-button-lg py-3 pr-10 pl-2.5 first:bg-action-accent/10 hover:bg-fg/5 first:hover:bg-action-accent/15">
        <svg aria-hidden className="size-8 shrink-0" viewBox="0 0 36 36">
          <circle
            className="stroke-line"
            cx="18"
            cy="18"
            fill="none"
            r="15"
            strokeWidth="3"
          />
          <circle
            className="stroke-action-accent"
            cx="18"
            cy="18"
            fill="none"
            pathLength="100"
            r="15"
            strokeDasharray={`${r.items ? (100 * r.answered) / r.items : 0} 100`}
            strokeLinecap="round"
            strokeWidth="3"
            transform="rotate(-90 18 18)"
          />
          <path d="M15 13l8 5-8 5Z" fill="currentColor" />
        </svg>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          {link}
          <span className="t-meta flex gap-1 text-fg-secondary">
            <span className="truncate">{r.workspaceName}</span>
            <span className="shrink-0">· {text}</span>
          </span>
        </div>
        {actions}
      </div>
    );
  return (
    <div className="group/card relative flex min-w-0 flex-col rounded-[10px] border border-divider px-4 py-3.5 hover:bg-surface-hover-bg">
      <div className="flex min-w-0 items-center gap-2 pr-7">
        {r.kind === 'revision' ? (
          <Icon
            className="shrink-0 text-tint-warning-fg"
            name="retry"
            size={18}
          />
        ) : (
          <FileIcon
            className="size-4.5 shrink-0"
            name={materialIconName(r.kind)}
          />
        )}
        {link}
      </div>
      <ProgressBar
        className="mt-4"
        height={4}
        tone="accent"
        value={r.items ? (100 * r.answered) / r.items : 0}
      />
      <p className="t-meta mt-2 flex justify-between gap-3 text-fg-muted">
        <span className="truncate">{text}</span>
        <span className="shrink-0">{relativeTime(r.at)}</span>
      </p>
      {actions}
    </div>
  );
}
