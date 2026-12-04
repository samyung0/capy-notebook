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

describe('a View record kept on the device (Q792 A)', () => {
  it('reads back its head and parts in the release and format that drew it', async () => {
    const { decodeKept, encodeKept } = await build('r1');
    const record = encodeKept('docx', { reading: null }, [
      new Uint8Array([1, 2]),
      new Uint8Array([3]),
    ]);
    const read = decodeKept<{ reading: null }>(record!, 'docx');
    expect(read?.meta.reading).toBeNull();
    expect(read?.parts.map((part) => [...part])).toEqual([[1, 2], [3]]);
    expect(decodeKept(record!, 'xlsx')).toBeNull();
  });

  it('holds for its release only, and a build without one keeps nothing (Q887 A)', async () => {
    const record = (await build('r1')).encodeKept('pptx', { slides: [] });
    expect((await build('r2')).decodeKept(record!, 'pptx')).toBeNull();
    const unreleased = await build(undefined);
    expect(unreleased.encodeKept('pptx', { slides: [] })).toBeNull();
    expect(unreleased.decodeKept(record!, 'pptx')).toBeNull();
  });
});
