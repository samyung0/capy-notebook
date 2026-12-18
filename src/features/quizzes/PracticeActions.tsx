import { type ReactNode, useEffect, useRef, useState } from 'react';
import { isNoAnswersError } from '@/api/client';
import type { Question } from '@/api/types';
import { Button } from '@/components/ui/Button';
import { fullPartLabel, isLonePart } from '@/features/questions/groups';
import {
  PartAnswerKey,
  QuestionBlockView,
} from '@/features/questions/QuestionView';
import type { LearnerQuestion } from '@/features/questions/types';
import { m } from '@/i18n';

type Prompt = LearnerQuestion | Question;

// Keep a reveal separate from the question runner. Replacing its question
// would reshuffle options and reset in-progress inputs.
export function PracticeActions({
  question,
  loadAnswer,
  onReveal,
  disabled,
  previous,
  children,
}: {
  question: Prompt;
  loadAnswer?: (id: string) => Promise<Question>;
  /** A question whose answer was shown: its later check counts as aided. */
  onReveal?: (id: string) => void;
  disabled: boolean;
  previous?: ReactNode;
  children: ReactNode;
}) {
  const [reveal, setReveal] = useState<{
    id: string;
    answer?: Question;
    error?: string;
  }>();
  const current = loadAnswer && reveal?.id === question.id ? reveal : undefined;
  const pending = !!current && !current.answer && !current.error;
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (current?.answer) panel.current?.scrollIntoView({ block: 'nearest' });
  }, [current?.answer]);
  async function toggle() {
    if (current?.answer) {
      setReveal(undefined);
      return;
    }
    if (!loadAnswer) return;
    setReveal({ id: question.id });
    try {
      const answer = await loadAnswer(question.id);
      setReveal({ answer, id: question.id });
      onReveal?.(question.id);
    } catch (err) {
      setReveal({
        error: isNoAnswersError(err)
          ? m.quiz_no_answers_configured()
          : m.quiz_answer_failed(),
        id: question.id,
      });
    }
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {previous}
        <div className="ml-auto flex flex-wrap justify-end gap-2">
          {loadAnswer && (
            <Button
              aria-busy={pending}
              aria-expanded={!!current?.answer}
              className="h-9 px-3 sm:px-3.5"
              disabled={disabled || pending}
              onClick={toggle}
              rounded="normal"
              size="sm"
              variant="outline"
            >
              {current?.answer ? m.quiz_hide_answer() : m.quiz_show_answer()}
            </Button>
          )}
          {children}
        </div>
      </div>
      {current?.error && (
        <p className="t-meta text-right text-tint-error-fg" role="alert">
          {current.error}
        </p>
      )}
      {current?.answer && (
        <section
          aria-label={m.question_ui_correct_answer()}
          className="grid min-w-0 scroll-mb-4 gap-4 rounded-card border border-divider p-4"
          ref={panel}
        >
          {current.answer.parts.map((part) => {
            const prompt = question.parts.find((p) => p.id === part.id)?.answer;
            return (
              <div className="flex min-w-0 gap-3" key={part.id}>
                {!isLonePart(question) && (
                  <span className="font-content-heading text-sm">
                    {fullPartLabel(question, part.id)}
                  </span>
                )}
                {part.answer.type === 'coding' && !part.solution.length ? (
                  <p className="t-meta text-fg-muted">
                    {m.quiz_no_answers_configured()}
                  </p>
                ) : (
                  <PartAnswerKey
                    order={
                      prompt && 'order' in prompt ? prompt.order : undefined
                    }
                    part={part}
                    solution={part.solution.map((block, i) => (
                      <QuestionBlockView block={block} key={i} />
                    ))}
                  />
                )}
              </div>
            );
          })}
        </section>
      )}
    </>
  );
}
