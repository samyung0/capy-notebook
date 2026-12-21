import {
  Link,
  useCanGoBack,
  useNavigate,
  useParams,
  useRouter,
} from '@tanstack/react-router';
import { useRef } from 'react';
import { loadQuizAnswer, useQuiz } from '@/api/hooks';
import { isMissing } from '@/api/queryClient';
import { PagePanel, StudyPanel } from '@/components/app/layout';
import { QueryPausedState } from '@/components/app/QueryPausedState';
import { WorkspaceError } from '@/components/app/WorkspaceError';
import { Button } from '@/components/ui/Button';
import { Skeleton } from '@/components/ui/feedback';
import { ItemFilms } from '@/features/films/ItemFilms';
import {
  RemovedAssetsContext,
  useRemovedAssets,
} from '@/features/materials/MediaAssetView';
import type { LearnerQuestion } from '@/features/questions/types';
import { AttemptBody } from '@/features/quizzes/AttemptBody';
import { blockHomeCrumb } from '@/features/quizzes/crumbs';
import {
  DrawingDraftScope,
  quizDraftScope,
} from '@/features/quizzes/drawing/drawingValue';
import { useLiveQuizQuestions } from '@/features/quizzes/liveQuizReads';
import { useQuizRun } from '@/features/quizzes/quizRun';
import { OnlyYouChip } from '@/features/workspace/HiddenChip';
import { m } from '@/i18n';

const NO_QUESTIONS: LearnerQuestion[] = [];

import type { Frame } from '@/features/quizzes/QuizPageHeader';

const QuizPanel: Frame = (props) => <StudyPanel fill {...props} />;

/** `/quizzes/$quizId/attempt`, inside the app. Shared links open the public
 * page instead (src/share/SharedQuiz.tsx). */
export default function QuizAttempt() {
  const params = useParams({ strict: false });
  const quizId = (params as { quizId: string }).quizId;
  return (
    <ItemFilms key={quizId} materialId={quizId}>
      <Attempt quizId={quizId} />
    </ItemFilms>
  );
}

function Attempt({ quizId }: { quizId: string }) {
  const control = useQuizRun(quizId);
  const {
    data: quiz,
    error,
    fetchStatus,
    isError,
    isLoading,
    isFetchedAfterMount,
    refetch,
  } = useQuiz(quizId, {
    errorBoundary: 'unlessMissing',
    fresh: true,
    variant: control.variant,
  });

  // The questions follow the quiz's live room as editors change them (D9).
  const questions = useLiveQuizQuestions(
    quizId,
    quiz?.questions ?? NO_QUESTIONS,
    !!quiz
  );
  const navigate = useNavigate();
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const removed = useRemovedAssets(quiz?.removedAssetIds, refetch);
  // Only the opening read refuses the page. A later one refused (the quiz
  // assigned to them since, say) leaves what shows (Epo 2026-11-05).
  const opened = useRef(false);
  if (quiz && isFetchedAfterMount && !isError) opened.current = true;

  if (fetchStatus === 'paused') {
    return (
      <PagePanel>
        <QueryPausedState className="h-full" />
      </PagePanel>
    );
  }
  if (isLoading || (!isFetchedAfterMount && !isError))
    return (
      <StudyPanel>
        <div className="h-full p-6">
          <Skeleton className="h-full w-full" />
        </div>
      </StudyPanel>
    );
  // Other failures without data go to the error boundary.
  if ((isMissing(error) && !opened.current) || !quiz)
    return <WorkspaceError backLabel={m.quiz_back()} backTo="/quizzes" />;

  return (
    <RemovedAssetsContext.Provider value={removed}>
      <DrawingDraftScope.Provider value={quizDraftScope(quiz.id)}>
        {/* No Clone here (Epo 2026-12-03), as on the flashcard page. */}
        <AttemptBody
          // A class member's own practice is theirs alone (Epo 2026-11-20).
          badge={quiz.onlyYou && <OnlyYouChip />}
          control={control}
          emptyAction={
            <Link className="mt-6 inline-flex" preload="intent" to="/files">
              <Button iconLeft="navigationBack" rounded="large">
                {m.quiz_back()}
              </Button>
            </Link>
          }
          frame={QuizPanel}
          inApp
          loadAnswer={
            quiz.graded
              ? undefined
              : (id) => loadQuizAnswer(quiz.id, id, control.variant)
          }
          name={quiz.name}
          onBack={() =>
            canGoBack ? router.history.back() : void navigate({ to: '/files' })
          }
          provenance={quiz.provenance}
          questions={questions}
          trail={[blockHomeCrumb(quiz)]}
        />
      </DrawingDraftScope.Provider>
    </RemovedAssetsContext.Provider>
  );
}
