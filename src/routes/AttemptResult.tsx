import {
  Link,
  linkOptions,
  useNavigate,
  useParams,
} from '@tanstack/react-router';
import { useAttempt, useFlashcardSet, useQuiz } from '@/api/hooks';
import { ErrorState } from '@/components/app/ErrorState';
import { PagePanel, StudyPanel } from '@/components/app/layout';
import { QueryPausedState } from '@/components/app/QueryPausedState';
import { TabContent } from '@/components/app/tabPanel';
import { Button, ErrorAction } from '@/components/ui/Button';
import { Skeleton } from '@/components/ui/feedback';
import { ItemFilms } from '@/features/films/ItemFilms';
import { FlashcardResult } from '@/features/flashcards/FlashcardResult';
import { SourcesLine } from '@/features/materials/MaterialAttributionFooter';
import type { Answer } from '@/features/quizzes/grade';
import { QuizQuestionList, QuizScore } from '@/features/quizzes/QuizPage';
import { QuizPageHeader } from '@/features/quizzes/QuizPageHeader';
import { attemptMeta, attemptMinutes } from '@/features/study/attempts';
import { studyLink } from '@/features/study/studyRoutes';
import { m } from '@/i18n';
import { unexpectedErrorId } from '@/lib/errors';
import { features } from '@/lib/features';
import { waitsForConnection } from '@/lib/online';

/** A quiz or flashcard attempt's result, under Learning / All results. */
export default function AttemptResult() {
  const params = useParams({ strict: false });
  const attemptId = (params as { attemptId: string }).attemptId;
  const navigate = useNavigate();
  const {
    data: attempt,
    error,
    fetchStatus,
    isLoading,
    isError,
  } = useAttempt(attemptId, {
    errorBoundary: false,
  });
  // The attempt snapshot carries no provenance; the quiz it was taken from
  // does, and the credit has to survive onto the result page. The query is
  // disabled until the attempt names its material, and a deleted quiz simply
  // renders no footer.
  const cards = attempt?.kind === 'flashcards';
  const { data: quiz } = useQuiz(cards ? '' : (attempt?.materialId ?? ''), {
    errorBoundary: false,
  });
  const { data: set } = useFlashcardSet(
    cards ? (attempt?.materialId ?? '') : '',
    { errorBoundary: false }
  );

  if (waitsForConnection(fetchStatus, attempt)) {
    return (
      <PagePanel>
        <QueryPausedState className="h-full" />
      </PagePanel>
    );
  }

  if (isLoading) {
    return (
      <StudyPanel>
        <div className="h-full p-6">
          <Skeleton className="h-full w-full" />
        </div>
      </StudyPanel>
    );
  }

  if (isError || !attempt) {
    return (
      <StudyPanel>
        <ErrorState
          action={
            <ErrorAction asChild back>
              {features.learning ? (
                <Link preload="intent" to="/learning">
                  {m.quiz_back()}
                </Link>
              ) : (
                <Link preload="intent" to="/">
                  {m.quiz_back()}
                </Link>
              )}
            </ErrorAction>
          }
          errorId={unexpectedErrorId(error)}
          title={m.quiz_attempt_unavailable()}
          variant="page"
        />
      </StudyPanel>
    );
  }

  const answers = attempt.answers as Record<string, Answer>;
  const hasBreakdown = attempt.questions.length > 0;
  // Learning is hidden: a result goes back to its workspace's Practice, or Home
  // once it has no workspace.
  const home = attempt.workspaceId
    ? linkOptions(studyLink(attempt.workspaceId, 'practice'))
    : linkOptions({ to: '/' });

  return (
    <StudyPanel
      header={
        <QuizPageHeader
          meta={attemptMeta(attempt)}
          // The date and workspace match the score's minutes and stat line.
          metaClassName="text-fg-secondary text-sm"
          onBack={() =>
            features.learning
              ? void navigate({ search: { tab: 'history' }, to: '/learning' })
              : void navigate(home)
          }
          title={attempt.quizName}
          trail={
            features.learning
              ? [
                  {
                    label: m.nav_study(),
                    link: linkOptions({ to: '/learning' }),
                  },
                  {
                    label: m.learning_tab_history(),
                    link: linkOptions({
                      search: { tab: 'history' },
                      to: '/learning',
                    }),
                  },
                ]
              : [
                  {
                    label: attempt.workspaceId
                      ? attempt.workspaceName
                      : m.nav_workspaces(),
                    link: home,
                  },
                ]
          }
        />
      }
    >
      <TabContent>
        {/* In the gap under the header, flush with the content's right edge: a
            dark button, no arrow (Epo 2026-11-13). */}
        {attempt.materialId && (
          <div className="-mt-2 mb-6 flex justify-end sm:-mt-5 sm:mb-3">
            <Button asChild variant="dark">
              {cards ? (
                <Link
                  params={{ flashcardSetId: attempt.materialId }}
                  preload="intent"
                  to="/flashcards/$flashcardSetId"
                >
                  {m.flashcards_study_again()}
                </Link>
              ) : (
                <Link
                  params={{ quizId: attempt.materialId }}
                  preload="intent"
                  to="/quizzes/$quizId/attempt"
                >
                  {m.quiz_redo()}
                </Link>
              )}
            </Button>
          </div>
        )}
        {cards ? (
          // A card film the reader's own access refuses plays through the set
          // (Epo 2026-12-18, "Result pages too").
          <ItemFilms materialId={attempt.materialId}>
            <FlashcardResult
              cards={attempt.cards}
              minutes={attempt.startedAt ? attemptMinutes(attempt) : undefined}
              previous={attempt.previous}
            />
          </ItemFilms>
        ) : hasBreakdown ? (
          <ItemFilms materialId={attempt.materialId}>
            <QuizScore
              awarded={attempt.correct}
              max={attempt.total}
              minutes={attempt.startedAt ? attemptMinutes(attempt) : undefined}
              questions={attempt.questions}
            />
            <div className="mt-12">
              <QuizQuestionList
                answers={answers}
                credits={quiz?.provenance?.questions}
                questions={attempt.questions}
                review
              />
            </div>
          </ItemFilms>
        ) : (
          <p className="text-fg-muted">{m.quiz_no_breakdown()}</p>
        )}
        <SourcesLine
          className="mt-16 pb-4"
          provenance={(cards ? set : quiz)?.provenance}
        />
      </TabContent>
    </StudyPanel>
  );
}
