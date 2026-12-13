import type { MaterialAuthor } from '@/api/types';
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
      data-public-theme-toggle=""
      icon="moon"
      // Important: Icon sets an inline display.
      iconClassName="dark:hidden!"
      type="button"
      variant="ghost-hover"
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
 * in land on the dashboard. Phones show only Sign up, whose page links to sign
 * in, so the header fits 360px. */
export function PublicNav() {
  return (
    <nav aria-label={m.summary_profile()} className="flex items-center gap-2">
      <PublicThemeButton />
      <Button
        asChild
        className="hidden sm:inline-flex"
        size="lg"
        variant="ghost-hover"
      >
        <a href="/sign-in">{m.action_sign_in()}</a>
      </Button>
      {/* Phones get the icon alone; the label stays for screen readers. */}
      <Button
        asChild
        className="h-(--control-h) w-10 min-w-0 rounded-xl px-0 sm:h-(--button-h-lg) sm:w-auto sm:min-w-24 sm:rounded-button-xl sm:px-6.5"
        size="lg"
      >
        <a href="/sign-up">
          {/* Important: Icon sets an inline display. */}
          <Icon className="sm:hidden!" name="profile" />
          <span className="max-sm:sr-only">{m.summary_sign_up()}</span>
        </a>
      </Button>
    </nav>
  );
}

/** The owner, avatar first (1px high to meet the text), then when the item
 * last changed. */
export function PublicByline({
  author,
  updatedAt,
}: {
  author: MaterialAuthor;
  updatedAt: string;
}) {
  return (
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
  );
}
