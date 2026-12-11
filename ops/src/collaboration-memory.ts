import type { Health } from './api';
import { formatBytes, formatCount } from './format';

/** The Health page's collaboration memory card (todo-collab-memory.md step
 * 6): used against the share, the swap within it and the last 24 hours'
 * refusals. Past the share is danger (growth outran the reserve); any
 * refusal, or no reading, a warning. */
export function collaborationMemoryCard(
  collaboration: Health['collaboration']
): {
  detail: string;
  tone: 'danger' | 'neutral' | 'warning';
  value: string;
} {
  const memory = collaboration.memory;
  if (!memory) {
    return {
      detail: collaboration.error ?? 'No reading',
      tone: 'warning',
      value: 'Unknown',
    };
  }
  const refusals = memory.refusals24h;
  return {
    detail: `${formatBytes(memory.swapBytes)} in swap · ${formatCount(refusals)} ${refusals === 1 ? 'refusal' : 'refusals'} in 24 hours`,
    tone:
      memory.usedBytes > memory.shareBytes
        ? 'danger'
        : refusals > 0
          ? 'warning'
          : 'neutral',
    value: `${formatBytes(memory.usedBytes)} of ${formatBytes(memory.shareBytes)}`,
  };
}
