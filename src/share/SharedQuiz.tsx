import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import {
  anonymousAssetUrl,
  anonymousQuizFilm,
  gradeAnonymousQuiz,
  loadAnonymousQuizAnswer,
} from '@/api/anonymous';
import type { AnonymousQuiz } from '@/api/types';
import { PublicByline } from '@/components/app/PublicHeader';
import { userToast } from '@/components/ui/userToast';
import { PublicFilmContext } from '@/features/films/publicFilm';
import { AssetUrlContext } from '@/features/materials/MediaAssetView';
import { AttemptBody } from '@/features/quizzes/AttemptBody';
import { questionSummary } from '@/features/quizzes/QuizSplit';
import { useLocalRun } from '@/features/quizzes/quizRun';
import { m } from '@/i18n';
import { type LocalQuizAttempt, localQuizAttempts } from '@/lib/localDb';
import { Reader, type Section } from './Reader';

const LAST_WORD = /\s+\S*$/;
const QuizSections = createContext<Section[]>([]);
function Frame({
  header,
  children,
}: {
  header?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Reader header={header} sections={useContext(QuizSections)}>
      {children}
    </Reader>
  );
}

/** `/share/quizzes/{token}`: the Worker renders it from the same edge-cached
 * data for every visitor and the browser hydrates it. Nothing here counts, signed
 * in or out (Epo 2026-11-03, Q640 B): the share route marks what has one right
 * answer, open answers stay Not marked, and only this browser keeps the try. */
export function SharedQuiz({
  quiz,
  token,
}: {
  quiz: AnonymousQuiz;
  token: string;
}) {
  const [past, setPast] = useState<LocalQuizAttempt[]>([]);
  const quizId = quiz.id;
  const readFilm = useMemo(
    () => (fileId: string, signal: AbortSignal) =>
      anonymousQuizFilm(token, fileId, signal),
    [token]
  );
  const sections = useMemo(
    () =>
      quiz.questions.map((question, i) => {
        const text = questionSummary(question);
        const excerpt =
          text.length > 52
            ? text.slice(0, 52).replace(LAST_WORD, '') + '…'
            : text;
        return { id: 'question-' + (i + 1), title: i + 1 + '. ' + excerpt };
      }),
    [quiz.questions]
  );
  useEffect(() => {
    localQuizAttempts(quizId)
      .then(setPast)
      .catch(() => setPast([]));
  }, [quizId]);

  const control = useLocalRun(
    quiz,
    past,
    (questionId, answers) => gradeAnonymousQuiz(token, { answers, questionId }),
    (attempt) =>
      setPast((current) => [
        attempt,
        ...current.filter((a) => a.id !== attempt.id),
      ]),
    () => userToast({ title: m.quiz_browser_save_failed(), variant: 'error' })
  );

  return (
    <AssetUrlContext.Provider
      value={(assetId) => anonymousAssetUrl(token, assetId)}
    >
      <PublicFilmContext.Provider value={readFilm}>
        <QuizSections.Provider value={sections}>
          <AttemptBody
            byline={
              <PublicByline
                author={quiz.author}
                description={quiz.description}
                tags={quiz.tags}
                updatedAt={quiz.updatedAt}
              />
            }
            control={control}
            footer={
              <div className="mt-6 grid gap-2 text-fg-muted">
                <p className="t-meta">{m.quiz_saved_in_browser()}</p>
                {past.length > 0 && (
                  <>
                    <p className="t-meta font-semibold">
                      {m.quiz_past_attempts()}
                    </p>
                    <ul className="t-meta grid gap-1">
                      {past.map((attempt) => (
                        <li key={attempt.id}>
                          {new Date(attempt.takenAt).toLocaleString()} ·{' '}
                          {attempt.correct} / {attempt.total}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            }
            frame={Frame}
            loadAnswer={(id) => loadAnonymousQuizAnswer(token, id)}
            name={quiz.name}
            neverMarks
            provenance={quiz.provenance}
            questions={quiz.questions}
            trail={[]}
          />
        </QuizSections.Provider>
      </PublicFilmContext.Provider>
    </AssetUrlContext.Provider>
  );
}
