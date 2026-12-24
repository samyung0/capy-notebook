import { m } from '@/i18n';
import { listText } from '@/lib/listText';

/**
 * What deleting or moving a film would do to the published graded quizzes that
 * show it (Epo 2026-12-23, "Warn before deleting"), by title; undefined when
 * none does. A title is empty for a workspace the caller no longer edits, and
 * one such leaves them all unnamed. `movesTo` is the workspace a move puts it
 * in; without it the film goes to the trash. `selected` says the film is one of
 * a selection.
 */
export function filmWarning(
  titles: string[] | undefined,
  { movesTo, selected = false }: { movesTo?: string; selected?: boolean } = {}
): string | undefined {
  if (!titles?.length) return;
  const names = listText(titles.map((title) => `"${title}"`));
  const shows = titles.includes('')
    ? selected
      ? m.film_a_quiz_shows_selected()
      : m.film_a_quiz_shows()
    : titles.length === 1
      ? selected
        ? m.film_quiz_shows_selected({ names })
        : m.film_quiz_shows({ names })
      : selected
        ? m.film_quizzes_show_selected({ names })
        : m.film_quizzes_show({ names });
  const shown = m.film_cannot_show();
  return `${shows} ${
    movesTo === undefined
      ? m.film_gone_until_restored({ shown })
      : m.film_gone_once_moved({ shown, workspace: movesTo })
  }`;
}
