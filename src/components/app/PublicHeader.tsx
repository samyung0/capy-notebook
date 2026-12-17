import type { MaterialAuthor } from '@/api/types';
import { TagBadge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { IconButton } from '@/components/ui/IconButton';
import { getLocale, m } from '@/i18n';

/**
 * Layout pieces for pages signed-out visitors can open: the workspace summary
 * (islands in server-rendered HTML) and shared standalone quizzes, flashcard
 * sets and notes. They need no router, so both can mount them.
 */

/** Shows the moon in light themes and the sun in dark ones by CSS alone, so
 * the server renders it for every visitor; publicChrome.ts switches the theme
 * on click. */
function PublicThemeButton() {
  return (
    <IconButton
      className="hover:bg-fg/10"
      data-public-theme-toggle=""
      icon="moon"
      // Important: Icon sets an inline display.
      iconClassName="dark:hidden!"
      type="button"
      variant="ghost"
    >
      <Icon className="hidden! dark:block!" name="sun" />
      <span className="sr-only dark:hidden">{m.public_theme_dark()}</span>
      <span className="sr-only hidden dark:inline">
        {m.public_theme_light()}
      </span>
    </IconButton>
  );
}

/** Every visitor gets the same header: it never reads auth, so it cannot shift
 * or flash, and the edge cache stays shared. Signed-in visitors who press Sign
 * in land on the dashboard. */
export function PublicNav() {
  return (
    <nav aria-label={m.summary_profile()} className="flex items-center gap-2">
      <PublicThemeButton />
      <Button asChild>
        <a href="/sign-in">{m.action_sign_in()}</a>
      </Button>
    </nav>
  );
}

/** The owner, avatar first (1px high to meet the text), then when the item
 * last changed. */
export function PublicByline({
  author,
  description,
  tags,
  updatedAt,
}: {
  author: MaterialAuthor;
  description?: string;
  tags?: string[];
  updatedAt: string;
}) {
  return (
    <>
      <p className="t-meta flex items-center gap-2 text-fg-muted">
        {author.avatarUrl && (
          <img
            alt=""
            className="size-6 shrink-0 -translate-y-px rounded-full object-cover"
            height={24}
            src={author.avatarUrl}
            width={24}
          />
        )}
        <span>
          {author.name} ·{' '}
          {m.note_updated({
            // UTC, so the server's render and the browser's agree on the day.
            date: new Intl.DateTimeFormat(getLocale(), {
              dateStyle: 'medium',
              timeZone: 'UTC',
            }).format(new Date(updatedAt)),
          })}
        </span>
      </p>
      {!!tags?.length && (
        <ul aria-label={m.common_tags()} className="flex flex-wrap gap-1.5">
          {tags.map((tag) => (
            <li className="flex min-w-0" key={tag}>
              <TagBadge value={tag} />
            </li>
          ))}
        </ul>
      )}
      {description && (
        <p className="wrap-anywhere whitespace-pre-line text-fg-secondary">
          {description}
        </p>
      )}
    </>
  );
}
