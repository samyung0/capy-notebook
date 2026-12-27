import type { DroppedAsset } from '@/api/types';
import { m } from '@/i18n';

const NAME_LENGTH = 60;

/** The questions a copy left out whole, by name, two at most. */
function questionNames(dropped: DroppedAsset[]) {
  const names = new Map(
    dropped.map(({ question, questionId }) => {
      const text = question ?? '';
      const line =
        text.length > NAME_LENGTH ? `${text.slice(0, NAME_LENGTH)}…` : text;
      return [questionId, `"${line || m.quiz_row_figure()}"`];
    })
  );
  const shown = [...names.values()].slice(0, 2);
  if (names.size > shown.length) shown.push('…');
  return { count: names.size, names: shown.join(', ') };
}

/** What a bank copy says it left out (Epo 2026-12-23): each question a missing
 * film or picture would have emptied, by name and why, then the films over the
 * caller's file limit. A film that is gone from a question copied without it
 * goes unsaid: the source already shows it can't be shown. */
export function leftOutText(dropped: DroppedAsset[]): string | undefined {
  const questions = dropped.filter((asset) => asset.question !== undefined);
  const holding = (large: boolean) =>
    new Set(
      questions
        .filter((asset) => Boolean(asset.limitBytes) === large)
        .map((asset) => asset.questionId)
    );
  const over = holding(true);
  const missing = holding(false);
  const named = (large: boolean, gone: boolean) =>
    questionNames(
      questions.filter(
        ({ questionId }) =>
          over.has(questionId) === large && missing.has(questionId) === gone
      )
    );
  const limit = dropped.find((asset) => asset.limitBytes)?.limitBytes ?? 0;
  const mb = Math.round(limit / 1024 / 1024);
  const large = named(true, false);
  const both = named(true, true);
  const gone = named(false, true);
  const films = new Set(
    dropped
      .filter((asset) => asset.limitBytes && asset.question === undefined)
      .map((asset) => asset.assetId)
  ).size;
  const said = [
    large.count === 1 && m.bank_question_left_out_large({ ...large, mb }),
    large.count > 1 && m.bank_questions_left_out_large({ ...large, mb }),
    both.count === 1 && m.bank_question_left_out_both({ ...both, mb }),
    both.count > 1 && m.bank_questions_left_out_both({ ...both, mb }),
    gone.count === 1 && m.bank_question_left_out_gone(gone),
    gone.count > 1 && m.bank_questions_left_out_gone(gone),
    films === 1 && m.bank_film_left_out({ mb }),
    films > 1 && m.bank_films_left_out({ count: films, mb }),
  ].filter(Boolean);
  return said.length > 0 ? said.join(' ') : undefined;
}
