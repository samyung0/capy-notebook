import { Link, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import {
  usePractice,
  useStudyHistory,
  useStudyTopics,
  useTopics,
  useWorkspaceAttempts,
} from '@/api/hooks';
import type { Attempt, ItemAttempts, PracticeItem } from '@/api/types';
import { ErrorState, InlineErrorState } from '@/components/app/ErrorState';
import { Button, PageButton } from '@/components/ui/Button';
import { SkeletonList } from '@/components/ui/feedback';
import { UnderlineLink } from '@/components/ui/UnderlineLink';
import { m } from '@/i18n';
import { unexpectedErrorId } from '@/lib/errors';
import { dateTimeLabel, dayMonth } from '../assignments/assignmentText';
import { resultLink } from '../attempts';
import { studyLink } from '../studyRoutes';
import { attemptGrid, LabelChip, ResultSquares } from '../topicLabels';
import { ItemName, openPracticeItem } from './PracticePage';
import { groupLabel, scoreText, sizeLabel } from './practiceText';
import { BackLink, PracticeFrame, RowScore } from './studyPage';
import { TopicTrail } from './TopicTrail';

export function TopicPage({
  topic,
  workspaceId,
}: {
  topic: string;
  workspaceId: string;
}) {
  const navigate = useNavigate();
  const {
    data: standings,
    isPending: pendingTopics,
    isError: topicError,
    error: topicsError,
    refetch: reloadTopics,
  } = useStudyTopics(workspaceId, { errorBoundary: false });
  const { data, isPending, isError, error, refetch } = usePractice(
    workspaceId,
    { errorBoundary: false }
  );
  const { data: topics } = useTopics(workspaceId);
  const {
    data: scores,
    isError: scoresFailed,
    error: scoresError,
    refetch: reloadScores,
  } = useWorkspaceAttempts(workspaceId);
  const back = (
    <BackLink
      label={m.workspace_tab_study()}
      onClick={() => void navigate(studyLink(workspaceId, 'summary'))}
    />
  );
  if (topicError || isError)
    return (
      <PracticeFrame>
        {back}
        <ErrorState
          className="h-auto py-20"
          errorId={unexpectedErrorId(topicError ? topicsError : error)}
          onRetry={() => {
            if (topicError) void reloadTopics();
            if (isError) void refetch();
          }}
          title={topicError ? m.summary_error() : m.practice_load_failed()}
          variant="panel"
        />
      </PracticeFrame>
    );
  if (pendingTopics || isPending)
    return (
      <PracticeFrame>
        {back}
        <SkeletonList className="mt-6" count={5} rowHeight={56} />
      </PracticeFrame>
    );
  const standing = standings.topics.find(
    (t) => (t.topicId ?? 'others') === topic
  );
  if (!standing)
    return (
      <PracticeFrame>
        {back}
        <ErrorState
          className="h-auto py-20"
          kind="notFound"
          title={m.topic_questions_not_found()}
          variant="panel"
        />
      </PracticeFrame>
    );
  const { group, topicId, right, asked, wrong, partial, unattempted } =
    standing;
  // Quizzes can cover topics beyond the one they are filed under.
  const files = data.items
    .filter((item) => (topicId ? item.covers.includes(topicId) : !item.topicId))
    .sort(
      (a, b) => Number(b.topicId === topicId) - Number(a.topicId === topicId)
    );
  const canStart = files.some((item) => item.kind === 'quiz' && item.size > 0);
  return (
    <PracticeFrame className="@container">
      <div className="grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-3">
        <div className="@[580px]:col-span-2">{back}</div>
        {canStart && (
          <PageButton
            className="@[580px]:col-start-2 @[580px]:row-start-2"
            iconLeft="play"
            onClick={() =>
              void navigate(
                studyLink(workspaceId, 'practice', { group, topicId })
              )
            }
          >
            {m.practice_start()}
          </PageButton>
        )}
        <div className="@[580px]:col-span-1 col-span-2 @[580px]:row-start-2 flex min-w-0 flex-wrap items-center gap-2.5">
          <h1 className="t-page-title wrap-anywhere">
            {groupLabel(group, standing.name)}
          </h1>
          <LabelChip label={standing.label} />
        </div>
      </div>
      <div className="mt-4">
        <TopicTrail full topic={standing} />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-fg-secondary text-sm">
        <span className="font-semibold text-fg">
          {m.summary_right({ asked: asked + unattempted, right })}
        </span>
        {partial > 0 && <span>{m.result_partial({ count: partial })}</span>}
        {wrong > 0 && <span>{m.result_wrong({ count: wrong })}</span>}
        {unattempted > 0 && (
          <span>{m.topic_questions_not_tried({ count: unattempted })}</span>
        )}
      </div>
      <section className="mt-6">
        <h2 className="t-subtitle font-bold">{m.topic_files()}</h2>
        {scoresFailed && (
          <InlineErrorState
            errorId={unexpectedErrorId(scoresError)}
            message={m.topic_results_error()}
            onRetry={() => void reloadScores()}
          />
        )}
        {files.length === 0 ? (
          <p className="mt-3 text-fg-muted">{m.practice_empty_topic()}</p>
        ) : (
          <ul className="mt-3 divide-y divide-divider border-divider border-y">
            {files.map((item) => (
              <TopicFile
                attempts={scores?.get(item.id)}
                from={
                  topicId && item.topicId !== topicId
                    ? item.topicId
                      ? topics?.find((t) => t.id === item.topicId)?.name
                      : m.topic_other_files()
                    : undefined
                }
                item={item}
                key={item.id}
                workspaceId={workspaceId}
              />
            ))}
          </ul>
        )}
      </section>
    </PracticeFrame>
  );
}

const previewCount = 2;
function TopicFile({
  item,
  from,
  attempts,
  workspaceId,
}: {
  item: PracticeItem;
  from?: string;
  attempts?: ItemAttempts;
  workspaceId: string;
}) {
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState(false);
  return (
    <li className="py-2.5">
      <button
        className="flex min-h-12 w-full min-w-0 items-center gap-3 rounded-button py-1 pr-2 text-left hover:bg-surface-hover-bg focus-visible:ring-2 focus-visible:ring-action"
        onClick={() => void openPracticeItem(navigate, item)}
        type="button"
      >
        <div className="min-w-0 flex-1">
          <ItemName
            kind={item.kind}
            onlyYou={item.onlyYou}
            title={item.title}
          />
          <div className="t-meta mt-1 pl-6 text-fg-muted">
            {sizeLabel(item.kind, item.size)}
            {from && <> · {m.topic_quiz_from({ topic: from })}</>}
            {item.kind === 'quiz' && (from || item.covers.length > 1) && (
              <> · {m.topic_whole_quiz()}</>
            )}
          </div>
        </div>
        {item.best && (
          <RowScore label={m.study_score_best()} value={scoreText(item.best)} />
        )}
      </button>
      {attempts && attempts.count > 0 && (
        <div className="mt-1 ml-6">
          {expanded ? (
            <AllAttempts item={item} workspaceId={workspaceId} />
          ) : (
            attempts.recent
              .slice(0, previewCount)
              .map((a) => (
                <AttemptRow at={a.takenAt} item={item} key={a.id} result={a} />
              ))
          )}
          {attempts.count > previewCount && (
            <UnderlineLink
              aria-expanded={expanded}
              className="mt-1"
              noArrow
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? m.schedule_show_less() : m.action_see_all()}
            </UnderlineLink>
          )}
        </div>
      )}
    </li>
  );
}

function AttemptRow({
  item,
  at,
  result,
}: {
  item: PracticeItem;
  at: string;
  result: Pick<Attempt, 'id' | 'correct' | 'total' | 'outcomes'>;
}) {
  const when = dayMonth(at);
  const score = scoreText(result);
  const grid = result.outcomes && attemptGrid(result.outcomes, item.size);
  const description = grid
    ? [
        `${m.review_result_right()} ${grid.counts.right}`,
        grid.counts.partial && m.result_partial({ count: grid.counts.partial }),
        m.result_wrong({ count: grid.counts.wrong }),
        grid.counts.unattempted &&
          m.topic_questions_not_tried({ count: grid.counts.unattempted }),
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  return (
    <Link
      {...resultLink({ id: result.id, kind: item.kind })}
      aria-description={description}
      aria-label={`${item.title} · ${when} · ${score}`}
      className="t-meta -ml-1.5 grid min-h-8 w-fit max-w-full @[500px]:grid-cols-[3.5rem_4rem_minmax(0,1fr)] grid-cols-[3rem_3rem_minmax(0,1fr)] items-center @[500px]:gap-x-3 gap-x-2 rounded-button px-1.5 py-1.5 transition-colors hover:bg-surface-hover-bg focus-visible:ring-2 focus-visible:ring-action"
      title={[dateTimeLabel(at), description].filter(Boolean).join(' · ')}
    >
      <span className="text-fg-muted">{when}</span>
      <span className="font-semibold">{score}</span>
      {grid && <ResultSquares grid results={grid.squares} />}
    </Link>
  );
}

function AllAttempts({
  item,
  workspaceId,
}: {
  item: PracticeItem;
  workspaceId: string;
}) {
  const {
    data,
    isPending,
    isError,
    error,
    refetch,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage,
  } = useStudyHistory(
    { materialId: item.id, workspaceIds: [workspaceId] },
    { errorBoundary: false }
  );
  if (isPending) return <SkeletonList count={1} rowHeight={64} />;
  if (isError && !isFetchNextPageError)
    return (
      <InlineErrorState
        errorId={unexpectedErrorId(error)}
        message={m.topic_results_error()}
        onRetry={() => void refetch()}
      />
    );
  return (
    <>
      {data?.pages
        .flatMap((page) => page.items)
        .filter((row) => row.materialId === item.id)
        .map((row) => (
          <AttemptRow at={row.at} item={item} key={row.id} result={row} />
        ))}
      {isFetchNextPageError ? (
        <InlineErrorState
          errorId={unexpectedErrorId(error)}
          message={m.topic_results_error()}
          onRetry={() => void fetchNextPage()}
        />
      ) : (
        hasNextPage && (
          <Button
            className="mt-2"
            disabled={isFetchingNextPage}
            onClick={() => void fetchNextPage()}
            size="sm"
            variant="outline"
          >
            {m.list_load_more()}
          </Button>
        )
      )}
    </>
  );
}
