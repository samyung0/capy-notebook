import { forgetPersistedQueries } from '@/api/queryPersistence';
import { claimCanvasViews } from '@/features/canvas/canvasViews';
import { claimQuizRuns } from '@/features/makeQuiz/quizRuns';
import { claimQuizWaits } from '@/features/makeQuiz/quizWaitStore';
import { claimAssetStore } from './assetStore';
import { claimLocalDrawingDrafts } from './localDb';
import { claimSourceCache } from './sourceCache';
import { claimUndoPayloads } from './undoPayloads';

/**
 * What this browser keeps for the signed-in account beside the query cache:
 * the source bytes (sourceCache.ts), the editor assets (assetStore.ts) and the agent Undo payloads, which hold
 * document content (undoPayloads.ts), and the names of Make a quiz files still reading
 * (quizWaitStore.ts) with the runs the panel follows (quizRuns.ts), the
 * drawing answers still being drawn (localDb drawingDrafts) and each canvas's
 * last view (canvasViews.ts). Claimed when the account is known,
 * before any read: another account's, or anyone's once signed out (`null`),
 * are deleted (r1 M1).
 */
export async function claimAccountData(owner: string | null): Promise<void> {
  claimCanvasViews(owner);
  claimQuizRuns(owner);
  claimQuizWaits(owner);
  await Promise.all([
    claimSourceCache(owner),
    claimAssetStore(owner),
    claimUndoPayloads(owner),
    // Without IndexedDB nothing was stored.
    claimLocalDrawingDrafts(owner).catch(() => undefined),
  ]);
}

/**
 * The browser where an account's deletion is confirmed clears what it kept
 * for it (Q315, Epo 2026-10-24): the account's unsent edit drafts, the stored
 * query cache, the source bytes and the agent Undo payloads. Another
 * account's drafts in this browser stay. A store that cannot be cleared is
 * left to the sign-out that follows.
 */
export async function clearAccountData(userId: string): Promise<void> {
  await Promise.all([
    // Loaded here only: the drafts code stays out of the app's entry (Q908).
    import('./editDrafts')
      .then(({ deleteAccountDrafts }) => deleteAccountDrafts(userId))
      .catch(() => undefined),
    forgetPersistedQueries(),
    claimAccountData(null),
  ]);
}
