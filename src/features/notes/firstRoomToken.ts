import { materialTokenQuery } from '@/api/hooks';
import { queryClient } from '@/api/queryClient';
import type { MaterialCollaborationToken } from '@/api/types';
import { MATERIAL_TOKEN_STALE_MS } from '@/lib/const';

/** Tokens a note's first JOIN took: never one an earlier mount used, so no
 * two editing sessions start from one token's client id (Q236). */
const usedTokens = new Set<string>();

/** The token the page asked for with the note's read (CenterContent, Q618),
 * for a note editor's first JOIN instead of a second request (Epo
 * 2026-11-30): unused, and fresh by its query's stale time. Null asks for a
 * fresh one. */
export function firstRoomToken(
  materialId: string,
  token: MaterialCollaborationToken
) {
  if (usedTokens.has(token.token)) return null;
  const cached = queryClient.getQueryCache().find({
    exact: true,
    queryKey: materialTokenQuery(materialId).queryKey,
  });
  if (
    cached?.state.data !== token ||
    cached.isStaleByTime(MATERIAL_TOKEN_STALE_MS)
  )
    return null;
  usedTokens.add(token.token);
  return token;
}
