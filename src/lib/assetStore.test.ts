import { beforeEach, expect, it, vi } from 'vitest';
import {
  claimAssetStore,
  dropStoredAsset,
  evictOldestAsset,
  readStoredAsset,
  storeAsset,
} from './assetStore';

/** Cache Storage as the browser keeps it, in memory, slow enough on each
 * call for two writes to overlap. */
class MemoryCache {
  readonly entries = new Map<string, Response>();
  private url(request: RequestInfo | URL) {
    return new URL(
      request instanceof Request ? request.url : String(request),
      'https://app.test'
    ).href;
  }
  async match(request: RequestInfo | URL) {
    await tick();
    return this.entries.get(this.url(request))?.clone();
  }
  async put(request: RequestInfo | URL, response: Response) {
    await tick();
    this.entries.set(this.url(request), response);
  }
  async delete(request: RequestInfo | URL) {
    return this.entries.delete(this.url(request));
  }
  async keys() {
    return [...this.entries.keys()].map((url) => new Request(url));
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

class MemoryStorage {
  readonly caches = new Map<string, MemoryCache>();
  async open(name: string) {
    let cache = this.caches.get(name);
    if (!cache) {
      cache = new MemoryCache();
      this.caches.set(name, cache);
    }
    return cache;
  }
  async delete(name: string) {
    return this.caches.delete(name);
  }
}

/** `navigator.locks` as one tab sees it: a lock's runs one after another. */
function memoryLocks() {
  const held = new Map<string, Promise<unknown>>();
  return {
    request: (name: string, run: () => Promise<unknown>) => {
      const next = (held.get(name) ?? Promise.resolve()).then(run);
      held.set(
        name,
        next.catch(() => undefined)
      );
      return next;
    },
  };
}

const MB = 2 ** 20;
const info = (assetId: string, sizeBytes = 1) => ({
  assetId,
  contentType: 'image/png',
  materialId: 'mat_note',
  // A macOS screenshot's name: a narrow no-break space before PM, and CJK.
  name: `${assetId} 3.04\u202fPM 筆記.png`,
  purpose: 'image',
  sizeBytes,
});
const file = (bytes: number) =>
  new Blob([new Uint8Array(bytes)], { type: 'image/png' });

beforeEach(async () => {
  vi.stubGlobal('caches', new MemoryStorage());
  vi.stubGlobal('navigator', {
    locks: memoryLocks(),
    storage: { estimate: async () => ({ quota: 10_000 * MB, usage: 0 }) },
  });
  await claimAssetStore('user_a');
});

it('keeps an asset with its details, to read back offline', async () => {
  await storeAsset(file(3), info('ea_1', 3));
  const stored = await readStoredAsset('ea_1');
  expect(stored?.info).toEqual(info('ea_1', 3));
  expect(stored?.blob.size).toBe(3);
});

it('keeps both of two assets stored at once', async () => {
  await Promise.all([
    storeAsset(file(1), info('ea_1')),
    storeAsset(file(1), info('ea_2')),
  ]);
  expect(await readStoredAsset('ea_1')).not.toBeNull();
  expect(await readStoredAsset('ea_2')).not.toBeNull();
});

it('drops the least recently used past 100 MB', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1000);
  await storeAsset(file(40 * MB), info('ea_old'));
  vi.setSystemTime(2000);
  await storeAsset(file(40 * MB), info('ea_read'));
  vi.setSystemTime(3000);
  await readStoredAsset('ea_old');
  vi.setSystemTime(4000);
  await storeAsset(file(40 * MB), info('ea_new'));
  vi.useRealTimers();
  expect(await readStoredAsset('ea_read')).toBeNull();
  expect(await readStoredAsset('ea_old')).not.toBeNull();
  expect(await readStoredAsset('ea_new')).not.toBeNull();
});

it('drops one asset, and the oldest for a draft write', async () => {
  await storeAsset(file(1), info('ea_1'));
  await storeAsset(file(1), info('ea_2'));
  await dropStoredAsset('ea_2');
  expect(await readStoredAsset('ea_2')).toBeNull();
  expect(await evictOldestAsset()).toBe(true);
  expect(await readStoredAsset('ea_1')).toBeNull();
});

it('stores nothing that lands after another account signed in', async () => {
  const late = storeAsset(file(1), info('ea_late'));
  await claimAssetStore('user_b');
  await late;
  expect(await readStoredAsset('ea_late')).toBeNull();
});

it('deletes what another account kept', async () => {
  await storeAsset(file(1), info('ea_1'));
  await claimAssetStore('user_a');
  expect(await readStoredAsset('ea_1')).not.toBeNull();
  await claimAssetStore('user_b');
  expect(await readStoredAsset('ea_1')).toBeNull();
});
