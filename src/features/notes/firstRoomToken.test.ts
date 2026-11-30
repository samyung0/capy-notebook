import { afterEach, describe, expect, it, vi } from 'vitest';
import { materialTokenQuery } from '@/api/hooks';
import { queryClient } from '@/api/queryClient';
import type { MaterialCollaborationToken } from '@/api/types';
import { firstRoomToken } from './firstRoomToken';

// Epo 2026-11-30: a note's first JOIN takes the token the page asked for with
// its read, once and while fresh, instead of asking a second time.
describe('firstRoomToken', () => {
  afterEach(() => {
    vi.useRealTimers();
    queryClient.clear();
  });

  const pageToken = (id: string) => {
    const token = {
      access: 'write',
      room: `material:${id}:schema:1`,
      token: `token-${id}`,
      url: 'wss://collab.test',
    } as MaterialCollaborationToken;
    queryClient.setQueryData(materialTokenQuery(id).queryKey, token);
    return token;
  };

  it("takes the page's token once while it is fresh", () => {
    vi.useFakeTimers();
    const token = pageToken('n1');
    expect(firstRoomToken('n1', token)).toBe(token);
    // A remount's first JOIN asks again (Q236).
    expect(firstRoomToken('n1', token)).toBeNull();
    const stale = pageToken('n2');
    vi.advanceTimersByTime(3 * 60 * 1000 + 1);
    expect(firstRoomToken('n2', stale)).toBeNull();
  });
});
