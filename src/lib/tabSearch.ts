/** Router validateSearch for a page whose tabs live in `?tab=`. Unknown
 * values drop out, so the page falls back to its first tab. */
export function tabSearch<T extends string>(tabs: readonly T[]) {
  return (search: Record<string, unknown>): { tab?: T } =>
    tabs.includes(search.tab as T) ? { tab: search.tab as T } : {};
}

export const SETTINGS_TABS = [
  'account',
  'customizations',
  'study',
  'notifications',
  'llm',
  'connected-apps',
  'danger',
] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];
const settingsTab = tabSearch(SETTINGS_TABS);
/** `q` is what the phone list's search holds. */
export const parseSettingsSearch = (
  search: Record<string, unknown>
): { tab?: SettingsTab; q?: string } => ({
  ...settingsTab(search),
  ...(typeof search.q === 'string' && search.q ? { q: search.q } : {}),
});

export const BILLING_TABS = ['usage', 'details', 'subscription'] as const;
export type BillingTab = (typeof BILLING_TABS)[number];
const billingTab = tabSearch(BILLING_TABS);
/** `reload=method` marks the return from saving the auto-reload card, which
 * reopens the auto-reload dialog. */
export const parseBillingSearch = (
  search: Record<string, unknown>
): { tab?: BillingTab; reload?: 'method' } => ({
  ...billingTab(search),
  ...(search.reload === 'method' ? { reload: 'method' as const } : {}),
});

export const LEARNING_TABS = ['overview', 'history', 'bank'] as const;
export type LearningTab = (typeof LEARNING_TABS)[number];
export const parseLearningSearch = tabSearch(LEARNING_TABS);

/** `files` is the default and stays out of the URL. */
export const FILES_TABS = ['files', 'canvas', 'trash'] as const;
export type FilesTab = (typeof FILES_TABS)[number];
