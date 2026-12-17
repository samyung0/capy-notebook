/**
 * Feature flags — a single switchboard for work that isn't ready to ship.
 * Flip a flag to `true` to re-enable its nav entry and routes everywhere.
 *
 * Optionally overridable at build time via Vite env, e.g.
 * `VITE_FEATURE_EXPLORE=true`.
 */
const env = import.meta.env as Record<string, string | undefined>;

const flag = (key: string, fallback: boolean): boolean => {
  const v = env[key];
  if (v === 'true') return true;
  if (v === 'false') return false;
  return fallback;
};

export const features = {
  /** Community explore page. */
  explore: flag('VITE_FEATURE_EXPLORE', false),
  /** Hidden while the tour is out of date. The checklist still works. */
  guidedTour: false,
  /** Learning page: rules and scores, no AI (Epo 2026-11-04). */
  learning: flag('VITE_FEATURE_LEARNING', true),
  /** Question bank's nav entry; /qb still opens by URL (Epo 2026-11-05). */
  questionBank: flag('VITE_FEATURE_QUESTION_BANK', false),
  /** Calendar / schedule page. */
  schedule: flag('VITE_FEATURE_SCHEDULE', false),
  /** Tasks page. */
  tasks: flag('VITE_FEATURE_TASKS', false),
} as const;

export type FeatureName = keyof typeof features;

export const isFeatureEnabled = (name: FeatureName): boolean => features[name];
