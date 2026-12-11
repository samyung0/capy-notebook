import { expect, it } from 'vitest';
import { collaborationMemoryCard } from './collaboration-memory';

const MIB = 1024 ** 2;

it('shows used against the share, swap and the day’s refusals', () => {
  const memory = {
    refusals24h: 0,
    reserveBytes: 550 * MIB,
    shareBytes: 2560 * MIB,
    swapBytes: 100 * MIB,
    usedBytes: 700 * MIB,
  };
  expect(collaborationMemoryCard({ memory })).toEqual({
    detail: '100.0 MB in swap · 0 refusals in 24 hours',
    tone: 'neutral',
    value: '700.0 MB of 2.5 GB',
  });
  expect(
    collaborationMemoryCard({ memory: { ...memory, refusals24h: 1 } }).tone
  ).toBe('warning');
  expect(
    collaborationMemoryCard({
      memory: { ...memory, usedBytes: 2600 * MIB },
    }).tone
  ).toBe('danger');
  expect(
    collaborationMemoryCard({
      error: 'collaboration metrics: 401',
      memory: null,
    })
  ).toEqual({
    detail: 'collaboration metrics: 401',
    tone: 'warning',
    value: 'Unknown',
  });
});
