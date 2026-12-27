import { useMutation } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { api } from '@/api/client';
import type {
  CheckReviewItemReq,
  GradedQuestion,
  ReviewItem,
  ReviewSessionRef,
} from '@/api/types';
import { Button } from '@/components/ui/Button';
import { userToast } from '@/components/ui/userToast';
import { ItemFilms } from '@/features/films/ItemFilms';
import type { Question } from '@/features/questions/types';
import { withCodingOutputs } from '@/features/quizzes/coding/submit';
import { answersForCheck } from '@/features/quizzes/drawing/drawingValue';
import type { Answers } from '@/features/quizzes/grade';
import { QuestionRunner } from '@/features/quizzes/QuestionRunner';
import { m } from '@/i18n';

/* One question of a review session: answered the quiz page's way, then shown
   checked, read only. */

/** A checked question: its result with the key, read only. */
export function CheckedQuestion({
  answers,
  materialId,
  question,
}: {
  answers: Answers;
  /** Its quiz, which its films play through. */
  materialId: string;
  question?: Question;
}) {
  return question ? (
    <ItemFilms materialId={materialId}>
      <QuestionRunner answers={answers} disabled question={question} review />
    </ItemFilms>
  ) : null;
}

/** Check sends the answers; the server grades them, records the rating in
 * the session and returns the question's key. */
export function QuestionItem({
  item,
  onChecked,
  session,
  source = true,
  link,
  onCheck,
  actions,
}: {
  item: ReviewItem;
  onChecked: (graded: GradedQuestion, answers: Answers) => void;
  session?: ReviewSessionRef;
  /** Names its quiz beside Check; off where the page header already does. */
  source?: boolean;
  /** In place of the quiz's name: a link to the question in its quiz. */
  link?: ReactNode;
  /** Check was sent: the server records it whatever happens to the page. */
  onCheck?: () => void;
  /** Before Check, e.g. a list's Skip. */
  actions?: ReactNode;
}) {
  const [answers, setAnswers] = useState<Answers>({});
  const { isPending: grading, mutate } = useMutation({
    meta: { errorToast: false },
    // A drawing goes as its board and image, as a check reads it; a review
    // keeps no drawing, so no pictures.
    mutationFn: async () =>
      api.post<GradedQuestion>('/review/check', {
        answers: await answersForCheck(
          await withCodingOutputs(answers, () =>
            api.get(
              `/study/${item.materialId}/coding-inputs?itemId=${encodeURIComponent(item.itemId)}`
            )
          ),
          false
        ),
        itemId: item.itemId,
        materialId: item.materialId,
        session,
      } satisfies CheckReviewItemReq),
    onError: () =>
      userToast({
        id: 'review-grade-failed',
        title: m.review_grade_failed(),
        variant: 'error',
      }),
  });
  // Passed per call: a mutate callback never fires once the question has
  // unmounted, so a grade landing after its dialog closed is dropped.
  const check = () => {
    onCheck?.();
    mutate(undefined, { onSuccess: (graded) => onChecked(graded, answers) });
  };

  return (
    <>
      <ItemFilms materialId={item.materialId}>
        <QuestionRunner
          answers={answers}
          disabled={grading}
          onChange={(partId, value) =>
            setAnswers((a) => ({ ...a, [partId]: value }))
          }
          question={item.question!}
        />
      </ItemFilms>
      <div className="flex items-center justify-between gap-3">
        {link ??
          (source ? (
            <span className="t-meta text-fg-muted">
              {m.review_from({ title: item.materialTitle })}
            </span>
          ) : (
            <span />
          ))}
        <div className="flex items-center gap-2">
          {actions}
          <Button
            className="h-9 px-3.5"
            disabled={grading}
            onClick={() => check()}
            rounded="normal"
            size="sm"
          >
            {m.review_check()}
          </Button>
        </div>
      </div>
    </>
  );
}
