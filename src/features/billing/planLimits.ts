import type { PlanTier } from '@/api/types';

export interface PlanLimits {
  creditLimitMicros: number;
  filesPerUpload: number;
  filesPerWorkspace: number;
  imageMaxBytes: number;
  /** Question banks an account owns, its default included. */
  itemBanksPerUser: number;
  ownedWorkspaceLimit: number | null;
  /** Questions one bank holds, by its owner's plan. */
  questionsPerItemBank: number;
  sourceFileMaxBytes: number;
  storageLimitBytes: number;
  textFileMaxBytes: number;
  topicsPerWorkspace: number;
}

/**
 * Explicit product-copy snapshot of `plan_limits` (initial schema plus 0069, 0070, 0114, 0136, 0154 and 0211,
 * Pro's 10,000 credits set directly in UAT on 2026-10-15, and Free's 300 monthly
 * credits set there on 2026-10-30; the 800-credit starter grant comes with the first saved card, migration 0109;
 * Internal, the developers' own plan, is deploy/internal-plan.sql).
 * This is intentionally not fetched through an API. Changing a value is an
 * explicit product action: update the SQL seed, this file, and any affected
 * Paraglide translations together.
 */
export const PLAN_LIMITS = {
  free: {
    creditLimitMicros: 300_000_000,
    filesPerUpload: 20,
    filesPerWorkspace: 100,
    imageMaxBytes: 2_097_152,
    itemBanksPerUser: 5,
    ownedWorkspaceLimit: 10,
    questionsPerItemBank: 100,
    sourceFileMaxBytes: 10_485_760,
    storageLimitBytes: 100_000_000,
    textFileMaxBytes: 2_097_152,
    topicsPerWorkspace: 10,
  },
  internal: {
    creditLimitMicros: 10_000_000_000,
    filesPerUpload: 20,
    filesPerWorkspace: 500,
    imageMaxBytes: 2_097_152,
    itemBanksPerUser: 500,
    ownedWorkspaceLimit: 500,
    questionsPerItemBank: 2000,
    sourceFileMaxBytes: 31_457_280,
    storageLimitBytes: 20_000_000_000,
    textFileMaxBytes: 2_097_152,
    topicsPerWorkspace: 100,
  },
  pro: {
    creditLimitMicros: 10_000_000_000,
    filesPerUpload: 20,
    filesPerWorkspace: 100,
    imageMaxBytes: 2_097_152,
    itemBanksPerUser: 50,
    ownedWorkspaceLimit: 50,
    questionsPerItemBank: 2000,
    sourceFileMaxBytes: 31_457_280,
    storageLimitBytes: 1_000_000_000,
    textFileMaxBytes: 2_097_152,
    topicsPerWorkspace: 20,
  },
} as const satisfies Record<PlanTier, PlanLimits>;
