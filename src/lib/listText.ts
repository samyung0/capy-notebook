import { getLocale, m } from '@/i18n';

const LISTED = 10;

/** "2", "2 and 4", or past ten "1, 2, …, and 5 more". */
export function listText(items: string[]) {
  const shown = items.slice(0, LISTED);
  if (items.length > LISTED)
    shown.push(m.common_list_more({ count: items.length - LISTED }));
  return new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(
    shown
  );
}
