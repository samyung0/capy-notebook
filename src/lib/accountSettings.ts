import type { SettingsTab } from './tabSearch';

declare module '@tanstack/react-router' {
  interface HistoryState {
    accountSettings?: { tab?: SettingsTab; q?: string };
    settingsFromList?: boolean;
  }
}

/** Keep the current route mounted while the address bar and shared links
 * show /settings. The background page keeps its own tab and search. */
export function settingsLink(tab?: SettingsTab, q?: string, fromList = false) {
  const search = { q, tab };
  return {
    hash: true as const,
    mask: { search, to: '/settings' as const },
    resetScroll: false,
    search: true as const,
    state: { accountSettings: search, settingsFromList: fromList },
    to: '.' as const,
  };
}
