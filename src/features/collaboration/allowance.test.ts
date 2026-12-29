import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { Allowance } from './allowance';

const config = readFileSync(
  'collaboration-rs/crates/server/src/config.rs',
  'utf8'
);
/** The server's own default for `name`. */
const server = (name: string) =>
  Number(
    config
      .match(new RegExp(`"COLLABORATION_${name}", ([\\d_]+)\\)`))?.[1]
      .replaceAll('_', '')
  );

afterEach(() => {
  vi.useRealTimers();
});

/** The server times a user out for a message past its burst. Past the tab's
 * own burst, messages go as fast as the server refills, so one the network
 * holds back would tip a tab pacing from the server's number over. Fails when
 * the server's burst is lowered alone, or the tab's raised to it. */
it('keeps a large action whose first message arrives late under the server’s burst', () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  const allowance = new Allowance();
  const [burst, perSecond] = [
    server('UPDATE_BURST'),
    server('UPDATES_PER_SECOND'),
  ];
  // Ordered, as a socket delivers: none before the first, 400 ms late.
  const arrivals = Array.from({ length: burst * 2 }, () =>
    Math.max(allowance.reserve(50), 400)
  );
  let left = burst;
  let last = arrivals[0];
  let least = burst;
  for (const at of arrivals) {
    left = Math.min(burst, left + ((at - last) / 1000) * perSecond) - 1;
    last = at;
    least = Math.min(least, left);
  }
  expect(burst).toBeGreaterThan(0);
  expect(least).toBeGreaterThanOrEqual(0);
});
