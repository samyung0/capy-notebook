import { afterEach, describe, expect, it, vi } from 'vitest';

/** keptPages as a build of `release` reads it. */
async function build(release: string | undefined) {
  vi.resetModules();
  vi.stubEnv('VITE_RELEASE_SHA', release);
  return import('./keptPages');
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('a DOCX View record kept on the device (Q792 A)', () => {
  it('reads back its head and parts in the release that drew it', async () => {
    const { decodeKept, encodeKept } = await build('r1');
    const record = encodeKept({ reading: null }, [
      new Uint8Array([1, 2]),
      new Uint8Array([3]),
    ]);
    const read = decodeKept<{ reading: null }>(record!);
    expect(read?.meta.reading).toBeNull();
    expect(read?.parts.map((part) => [...part])).toEqual([[1, 2], [3]]);
  });

  it('holds for its release only, and a build without one keeps nothing (Q887 A)', async () => {
    const record = (await build('r1')).encodeKept({ pages: [] });
    expect((await build('r2')).decodeKept(record!)).toBeNull();
    const unreleased = await build(undefined);
    expect(unreleased.encodeKept({ pages: [] })).toBeNull();
    expect(unreleased.decodeKept(record!)).toBeNull();
  });
});
