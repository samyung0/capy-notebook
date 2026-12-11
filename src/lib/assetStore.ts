import { leavesDraftReserve } from './sourceCache';

/**
 * The images and boards this device keeps of what the signed-in account
 * opened, by editor asset id (todo-asset-loader.md, Epo 2026-12-10). An
 * asset's bytes never change after upload, so a copy stays good for as long
 * as its reader may read it, which the loader checks before showing it
 * (assetLoader.ts). 100 MB, least recently used out first, leaving offline
 * drafts their reserve (sourceCache.ts); a refused draft write evicts from
 * here too. Private mode or a failing store reads as a miss, silently.
 *
 * Its own Cache Storage cache and index, apart from the source bytes: a canvas
 * stores many images at once, so every change to the index runs alone, across
 * this origin's tabs (`navigator.locks`). A read marks its use in memory, and
 * the next change writes it.
 */
const NAME = 'capy-asset-bytes';
const LIMIT_BYTES = 100 * 2 ** 20;
// Cache keys are requests; these paths are never fetched.
const INDEX = '/capy-asset-cache/index.json';
const ENTRY_PREFIX = '/capy-asset-cache/asset/';
/** The asset's details beside its bytes, the same response. */
const INFO_HEADER = 'x-capy-asset';

/** What the loader needs of an asset to show its copy offline. */
export interface StoredAssetInfo {
  assetId: string;
  contentType: string;
  materialId?: string;
  name: string;
  purpose: string;
  sizeBytes: number;
}

interface Entry {
  id: string;
  size: number;
  /** When it was last stored or read. */
  used: number;
}

interface Index {
  entries: Entry[];
  /** The account that opened what is kept. */
  owner?: string;
}

/** Reads since the index was last written: id to when. */
const reads = new Map<string, number>();
/** The account the store was last claimed for: a download that lands after
 * another account's claim stores nothing. */
let claimed: string | null = null;

const entryKey = (id: string) => `${ENTRY_PREFIX}${encodeURIComponent(id)}`;

async function open(): Promise<Cache | null> {
  try {
    return (await globalThis.caches?.open(NAME)) ?? null;
  } catch {
    return null;
  }
}

async function readIndex(cache: Cache): Promise<Index> {
  try {
    const stored = await cache.match(INDEX);
    const index = stored ? ((await stored.json()) as Index) : null;
    return index && Array.isArray(index.entries) ? index : { entries: [] };
  } catch {
    return { entries: [] };
  }
}

/** The index with the reads since its last write, newest first. */
function withReads(index: Index): Entry[] {
  const entries = index.entries.map((entry) => ({
    ...entry,
    used: Math.max(entry.used, reads.get(entry.id) ?? 0),
  }));
  reads.clear();
  return entries.sort((a, b) => b.used - a.used);
}

/** Runs a change to the store alone, across this origin's tabs. */
const locked = <T>(run: (cache: Cache) => Promise<T>) =>
  navigator.locks.request(NAME, async () => {
    const cache = await open();
    return cache ? run(cache) : null;
  });

/** The asset's bytes and details as this device keeps them, or null. */
export async function readStoredAsset(
  id: string
): Promise<{ blob: Blob; info: StoredAssetInfo } | null> {
  try {
    const cache = await open();
    const stored = await cache?.match(entryKey(id));
    const info = stored?.headers.get(INFO_HEADER);
    if (!(stored && info)) return null;
    const parsed = JSON.parse(decodeURIComponent(info)) as StoredAssetInfo;
    const blob = await stored.blob();
    reads.set(id, Date.now());
    return { blob, info: parsed };
  } catch {
    return null;
  }
}

/** Keeps an asset's bytes, dropping the least recently used past the limit.
 * Only a store an account claimed takes them: a download landing after
 * sign-out stores nothing. */
export async function storeAsset(
  blob: Blob,
  info: StoredAssetInfo
): Promise<void> {
  const owner = claimed;
  try {
    if (!owner || blob.size > LIMIT_BYTES) return;
    if (!(await leavesDraftReserve(blob.size))) return;
    await locked(async (cache) => {
      const index = await readIndex(cache);
      if (index.owner !== owner) return;
      const id = info.assetId;
      await cache.put(
        entryKey(id),
        new Response(blob, {
          headers: {
            'content-type': blob.type,
            // A header takes Latin-1 only; names are any text.
            [INFO_HEADER]: encodeURIComponent(JSON.stringify(info)),
          },
        })
      );
      const entries = [
        { id, size: blob.size, used: Date.now() },
        ...withReads(index).filter((entry) => entry.id !== id),
      ];
      let total = 0;
      const kept = entries.filter((entry) => {
        total += entry.size;
        return total <= LIMIT_BYTES;
      });
      // What the index no longer names goes: entries past the limit, and bytes
      // a write lost in a crash left behind.
      const keep = new Set([INDEX, ...kept.map((entry) => entryKey(entry.id))]);
      for (const request of await cache.keys())
        if (!keep.has(new URL(request.url).pathname))
          await cache.delete(request);
      await cache.put(INDEX, Response.json({ ...index, entries: kept }));
    });
  } catch {
    // Not stored: the next open downloads again.
  }
}

/** Deletes an asset's copy: its read was refused, or its bytes failed. */
export async function dropStoredAsset(id: string): Promise<void> {
  try {
    // Most asked-for ids gone were never kept (a peer's image still going up).
    if (!(await (await open())?.match(entryKey(id)))) return;
    await locked(async (cache) => {
      await cache.delete(entryKey(id));
      const index = await readIndex(cache);
      const entries = withReads(index).filter((entry) => entry.id !== id);
      await cache.put(INDEX, Response.json({ ...index, entries }));
    });
  } catch {
    // Unreachable store: nothing it holds is read either.
  }
}

/**
 * Deletes the least recently used copy, for a draft write the storage quota
 * refused (draftStore.ts): offline drafts come first. False when nothing is
 * left to delete, or no store is reachable.
 */
export async function evictOldestAsset(): Promise<boolean> {
  try {
    return !!(await locked(async (cache) => {
      const index = await readIndex(cache);
      const entries = withReads(index);
      const oldest = entries.pop();
      if (!oldest) return false;
      const evicted = await cache.delete(entryKey(oldest.id));
      await cache.put(INDEX, Response.json({ ...index, entries }));
      return evicted;
    }));
  } catch {
    return false;
  }
}

/**
 * Runs when the signed-in account is known, before any read: a store filled
 * by another account (or any store once signed out, `null`) is deleted.
 */
export async function claimAssetStore(owner: string | null): Promise<void> {
  try {
    reads.clear();
    claimed = owner;
    await navigator.locks.request(NAME, async () => {
      const cache = owner ? await open() : null;
      if (owner && cache && (await readIndex(cache)).owner === owner) return;
      await globalThis.caches?.delete(NAME);
      if (!owner) return;
      const fresh = await open();
      await fresh?.put(INDEX, Response.json({ entries: [], owner }));
    });
  } catch {
    // Without Cache Storage nothing was stored.
  }
}
