import type { FilmsShownIn } from '@/api/types';
import { m } from '@/i18n';
import { listText } from '@/lib/listText';

/**
 * Where films about to be deleted are shown (Epo 2026-12-24, "warn for any
 * item"): the items the person edits by title, the rest counted as private
 * files; undefined when none shows them. `goes` is what is deleted: a film,
 * a selection with one or several films (to the trash), or a workspace (for
 * good).
 */
export function filmWarning(
  shownIn: FilmsShownIn | undefined,
  goes: 'film' | 'oneSelected' | 'selected' | 'workspace' = 'film'
): string | undefined {
  if (!shownIn || shownIn.titles.length + shownIn.others === 0) return;
  const { others, titles } = shownIn;
  const names = listText([
    ...titles.map((title) => `"${title}"`),
    ...(others === 1 ? [m.film_shown_private_one()] : []),
    ...(others > 1 ? [m.film_shown_private({ count: others })] : []),
  ]);
  const shown = m.film_cannot_show();
  if (goes === 'film')
    return `${m.film_shown_in({ names })} ${m.film_gone_until_restored({ shown })}`;
  if (goes === 'oneSelected')
    return `${m.film_selected_one_shown_in({ names })} ${m.film_gone_until_restored({ shown })}`;
  if (goes === 'selected')
    return `${m.film_selected_shown_in({ names })} ${m.film_all_gone_until_restored({ shown })}`;
  return `${m.film_workspace_shown_in({ names })} ${m.film_gone_for_good({ shown })}`;
}
