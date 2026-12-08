/** `@/i18n` in the viewer's build: the messages the page shows, in each locale, written
 * in by the build; the page's `lang` (the host's locale) picks one, else English. Any
 * other message (the board check's) is its key, never shown here. */
declare const VIEWER_MESSAGES: Record<string, Record<string, string>>;

const table = () =>
  VIEWER_MESSAGES[document.documentElement.lang.split('-')[0]] ??
  VIEWER_MESSAGES.en;

export const m = new Proxy(
  {},
  {
    get: (_, key: string) => () =>
      table()[key] ?? VIEWER_MESSAGES.en[key] ?? key,
  }
);
