import { api, isApiError } from '@/api/client';
import type {
  CheckedEditorAsset,
  ResolvedEditorAsset,
} from '@/api/editorAssets';
import {
  dropStoredAsset,
  readStoredAsset,
  type StoredAssetInfo,
  storeAsset,
} from '@/lib/assetStore';

/**
 * Every editor asset a page shows (a note's, a question's, a card's or a
 * canvas's image, a drawn board, a clip), loaded once per device and checked
 * per file before it shows (todo-asset-loader.md, Epo 2026-12-10):
 *
 * - An asset confirmed readable in the last 5 minutes shows at once, from
 *   memory or this device. Otherwise one `check`, for every id asked within a
 *   few milliseconds, comes first, so a trashed or refused file never shows.
 * - Readable: the device copy shows, or the file downloads with the link the
 *   check signed and is kept (assetStore.ts). A clip streams from that link
 *   and is never kept: `<audio>` downloads on its own (Q4).
 * - Gone (missing, trashed for this reader, refused): its copy goes, and the
 *   ask fails with `AssetGone`. Nothing remembers the answer: the next ask
 *   checks again, as a save may bring the image back.
 * - No answer (offline, a 5xx, a 429, a 401): the device copy shows,
 *   unconfirmed, and is checked again once the connection is back.
 * - Held by a view (`holdAsset`): checked again every 5 minutes, all held ids
 *   in one `check`; one found gone tells its views.
 */

/** How long a readable answer stands, and the pace held ids are checked at. */
const CONFIRMED_MS = 5 * 60_000;
/** Ids asked within this go in one `check`. Not an animation frame: a hidden
 * tab has none. */
const BATCH_MS = 10;
/** How long before its expiry a clip's link stops being handed out. */
const EXPIRY_MARGIN_MS = 30_000;
/** How long a file's `blob:` URL outlives its last view: a view shown again
 * soon (a remount, Preview and back) paints from it at once. */
const URL_LINGER_MS = 10_000;

export type AssetInfo = StoredAssetInfo;

/** A loaded asset: its file, or for a clip the link it streams from. */
export type LoadedAsset = AssetInfo &
  ({ blob: Blob; link?: undefined } | { blob?: undefined; link: string });

/** The asset is missing, trashed for this reader, or refused. */
export class AssetGone extends Error {
  readonly assetId: string;

  constructor(assetId: string) {
    super(`editor asset ${assetId} is not readable`);
    this.assetId = assetId;
    this.name = 'AssetGone';
  }
}

interface Known {
  /** The file, while a view holds it. */
  blob?: Blob;
  /** When a check last said readable; 0 when none has in this tab. */
  confirmed: number;
  /** Each holding view's word for "gone", and the file it shows. */
  holders: Map<() => void, Blob | undefined>;
  info?: AssetInfo;
  /** The last signed link and when it lapses. */
  link?: { expires: number; url: string };
  /** `blob:` URLs by file: one for every view of a file. Views of one asset
   * can hold two files a while (one downloaded again after a failure). */
  urls: Map<Blob, string>;
}

const known = new Map<string, Known>();
/** Loads in flight, by id: views of one image asking together share one. */
const loading = new Map<string, Promise<LoadedAsset>>();
/** Bumped by `forgetAssets`: a load from before then lands nowhere. */
let era = 0;

function record(id: string): Known {
  let entry = known.get(id);
  if (!entry) {
    entry = { confirmed: 0, holders: new Map(), urls: new Map() };
    known.set(id, entry);
  }
  return entry;
}

type ReadableAsset = Extract<CheckedEditorAsset, { readable: true }>;

const infoOf = ({
  expiresAt: _at,
  readable: _readable,
  modelUrl: _model,
  url: _url,
  ...info
}: ReadableAsset): AssetInfo => info;

// ----- one check for the ids asked together -----

type Waiting = {
  reject: (error: unknown) => void;
  resolve: (answer: CheckedEditorAsset) => void;
};
let queued = new Map<string, Waiting[]>();
/** A flush is set to run. */
let flushSet = false;

function check(id: string): Promise<CheckedEditorAsset> {
  return new Promise((resolve, reject) => {
    const waiting = queued.get(id) ?? [];
    waiting.push({ reject, resolve });
    queued.set(id, waiting);
    if (flushSet) return;
    flushSet = true;
    setTimeout(() => void flush(), BATCH_MS);
  });
}

/** The check's API, loaded on first use: the share renderer's server build
 * takes this module in but never checks, and gets an empty module for that
 * one (vite.config.ts `BROWSER_ONLY`). */
const editorAssetsApi = () => import('@/api/editorAssets');

async function flush() {
  flushSet = false;
  const asked = queued;
  queued = new Map();
  const ids = [...asked.keys()];
  let api: Awaited<ReturnType<typeof editorAssetsApi>>;
  try {
    api = await editorAssetsApi();
  } catch (error) {
    // Its chunk didn't load (offline): no answer, as a failed request.
    for (const waiting of asked.values())
      for (const { reject } of waiting) reject(error);
    return;
  }
  const { checkEditorAssets, EDITOR_ASSET_CHECK_MAX } = api;
  for (let at = 0; at < ids.length; at += EDITOR_ASSET_CHECK_MAX) {
    const part = ids.slice(at, at + EDITOR_ASSET_CHECK_MAX);
    checkEditorAssets(part).then(
      ({ assets }) => {
        const answers = new Map(assets.map((asset) => [asset.assetId, asset]));
        for (const id of part) {
          const answer = answers.get(id);
          for (const waiting of asked.get(id) ?? [])
            if (answer) waiting.resolve(answer);
            else waiting.reject(new Error(`check left out ${id}`));
        }
      },
      (error: unknown) => {
        for (const id of part)
          for (const waiting of asked.get(id) ?? []) waiting.reject(error);
      }
    );
  }
}

/** A failure that says nothing about the asset (unreachable, a 5xx, a 429, a
 * 401 on the whole request): the device copy may show. */
function unanswered(error: unknown) {
  if (!isApiError(error)) return true;
  return error.status >= 500 || error.status === 429 || error.status === 401;
}

// ----- loading -----

/** Start a checked read while the uploaded JSON is in hand, so a later
 * offline open can use the device copy. A failed check leaves the save
 * intact. Ignore uploads that finished after the account changed. */
export function boardUpload() {
  const at = era;
  return (id: string, blob: Blob) => {
    if (at === era) void load(id, false, blob).catch(() => undefined);
  };
}

/** Takes an asset off this tab and device, and tells its views. */
function gone(id: string) {
  const entry = known.get(id);
  known.delete(id);
  if (entry) revokeUrls(entry);
  void dropStoredAsset(id);
  for (const tell of entry?.holders.keys() ?? []) tell();
}

function confirm(id: string, asset: ReadableAsset) {
  const entry = record(id);
  entry.info = infoOf(asset);
  entry.confirmed = Date.now();
  entry.link =
    asset.purpose === 'board'
      ? undefined
      : { expires: Date.parse(asset.expiresAt), url: asset.url };
  return entry;
}

const liveLink = (entry: Known) =>
  entry.link && entry.link.expires - Date.now() > EXPIRY_MARGIN_MS
    ? entry.link.url
    : undefined;

/** The asset as this tab holds it, confirmed in the last 5 minutes: shown
 * without waiting. */
export function peekAsset(id: string): LoadedAsset | undefined {
  const entry = known.get(id);
  if (!entry?.info || Date.now() - entry.confirmed > CONFIRMED_MS) return;
  if (entry.blob) return { ...entry.info, blob: entry.blob };
  const link = entry.info.purpose === 'audio' && liveLink(entry);
  return link ? { ...entry.info, link } : undefined;
}

/**
 * The asset, checked first unless confirmed in the last 5 minutes. `fresh`
 * (its file failed to show) skips the device copy and downloads again.
 * Fails with `AssetGone` when it may not show.
 */
export function loadAsset(
  id: string,
  { fresh = false, signal }: { fresh?: boolean; signal?: AbortSignal } = {}
): Promise<LoadedAsset> {
  // A load its caller may abort is not shared, so aborting stops no other.
  return signal ? loadOnce(id, fresh, undefined, signal) : load(id, fresh);
}

function load(
  id: string,
  fresh: boolean,
  uploadedBoard?: Blob
): Promise<LoadedAsset> {
  const key = fresh ? `${id} fresh` : id;
  let load = loading.get(key);
  if (!load) {
    const started = loadOnce(id, fresh, uploadedBoard).finally(() => {
      // A load from before a sign-out leaves the next account's be.
      if (loading.get(key) === started) loading.delete(key);
    });
    load = started;
    loading.set(key, load);
  }
  return load;
}

async function loadOnce(
  id: string,
  fresh: boolean,
  uploadedBoard?: Blob,
  signal?: AbortSignal
): Promise<LoadedAsset> {
  const at = era;
  const held = fresh ? undefined : peekAsset(id);
  if (held) return held;
  if (fresh) await dropStoredAsset(id);
  const device = fresh ? Promise.resolve(null) : readStoredAsset(id);
  if (!fresh && recentlyConfirmed(id)) {
    const copy = await device;
    if (copy) return keep(id, at, copy.info, copy.blob);
  }
  let answer: CheckedEditorAsset;
  try {
    answer = await check(id);
  } catch (error) {
    if (!unanswered(error)) throw error;
    // Nothing decided: what this device holds shows until the next check.
    const copy = await device;
    if (copy) return keep(id, at, copy.info, copy.blob);
    const entry = known.get(id);
    const link = entry?.info?.purpose === 'audio' && liveLink(entry);
    if (entry?.info && link) return { ...entry.info, link };
    throw error;
  }
  if (at !== era) throw new AssetGone(id);
  if (!answer.readable) {
    gone(id);
    throw new AssetGone(id);
  }
  const entry = confirm(id, answer);
  const info = infoOf(answer);
  if (answer.purpose === 'audio') return { ...info, link: answer.url };
  // A fresh load downloads again: the file in hand just failed to show.
  const copy = (fresh ? undefined : entry.blob) ?? (await device)?.blob;
  if (copy) return keep(id, at, info, copy);
  if (answer.purpose === 'board') {
    let board = uploadedBoard;
    if (!board) {
      const json = await api.get<unknown>(
        `/editor-assets/${encodeURIComponent(id)}/board`
      );
      board = new Blob([JSON.stringify(json)], {
        type: 'application/json',
      });
    }
    if (at === era) void storeAsset(board, info);
    return keep(id, at, info, board);
  }
  const response = await fetch(answer.url, { signal });
  if (!response.ok)
    throw new Error(`editor asset fetch failed: ${response.status}`);
  const blob = await response.blob();
  if (at === era) void storeAsset(blob, info);
  return keep(id, at, info, blob);
}

const recentlyConfirmed = (id: string) => {
  const entry = known.get(id);
  return !!entry && Date.now() - entry.confirmed <= CONFIRMED_MS;
};

function keep(id: string, at: number, info: AssetInfo, blob: Blob) {
  if (at !== era) throw new AssetGone(id);
  const entry = record(id);
  entry.info = info;
  if (entry.holders.size) entry.blob = blob;
  return { ...info, blob };
}

// ----- views holding assets, checked again every 5 minutes -----

let rechecking: ReturnType<typeof setInterval> | undefined;

/** Checks every held asset again, in one `check`. */
async function recheckHeld() {
  const ids = [...known].filter(([, entry]) => entry.holders.size);
  if (!ids.length) {
    clearInterval(rechecking);
    rechecking = undefined;
    return;
  }
  const at = era;
  await Promise.all(
    ids.map(([id]) =>
      check(id).then(
        (answer) => {
          if (at !== era) return;
          if (answer.readable) confirm(id, answer);
          else gone(id);
        },
        // No answer: asked again at the next turn or reconnect.
        () => undefined
      )
    )
  );
}

if (typeof window !== 'undefined')
  window.addEventListener('online', () => void recheckHeld());

/**
 * Keeps `id` in the 5-minute recheck while a view shows it. `onGone` runs
 * if a recheck finds it gone. Returns the release.
 */
export function holdAsset(
  id: string,
  blob: Blob | undefined,
  onGone: () => void
): () => void {
  const entry = record(id);
  entry.holders.set(onGone, blob);
  if (blob) entry.blob = blob;
  rechecking ??= setInterval(() => void recheckHeld(), CONFIRMED_MS);
  return () => {
    entry.holders.delete(onGone);
    sweepLater(entry);
    // The device keeps it; memory only while something shows it.
    if (!entry.holders.size) entry.blob = undefined;
  };
}

/** The `blob:` URL of a loaded file, one for every view of it, revoked a
 * while after no view holds that file. */
export function assetUrl(id: string, blob: Blob): string {
  const entry = record(id);
  let url = entry.urls.get(blob);
  if (!url) {
    url = URL.createObjectURL(blob);
    entry.urls.set(blob, url);
    // Made for a render that may never hold it.
    sweepLater(entry);
  }
  return url;
}

function sweepLater(entry: Known) {
  setTimeout(() => {
    const held = new Set(entry.holders.values());
    for (const [blob, url] of entry.urls)
      if (!held.has(blob)) {
        URL.revokeObjectURL(url);
        entry.urls.delete(blob);
      }
  }, URL_LINGER_MS);
}

function revokeUrls(entry: Known) {
  for (const url of entry.urls.values()) URL.revokeObjectURL(url);
  entry.urls.clear();
}

/** Whether the asset may show, checked unless confirmed in the last 5
 * minutes, without loading its file. Fails when the check has no answer. */
export async function assetReadable(id: string): Promise<boolean> {
  if (recentlyConfirmed(id)) return true;
  const answer = await check(id);
  if (answer.readable) confirm(id, answer);
  else gone(id);
  return answer.readable;
}

/** Each asset's answer, many at once (a note's export): its link, or null
 * when it may not show. */
export async function checkAssets(
  ids: string[],
  signal?: AbortSignal
): Promise<Map<string, ResolvedEditorAsset | null>> {
  const { checkEditorAssets, EDITOR_ASSET_CHECK_MAX } = await editorAssetsApi();
  const answers = new Map<string, ResolvedEditorAsset | null>();
  const unique = [...new Set(ids)];
  for (let at = 0; at < unique.length; at += EDITOR_ASSET_CHECK_MAX) {
    const { assets } = await checkEditorAssets(
      unique.slice(at, at + EDITOR_ASSET_CHECK_MAX),
      signal
    );
    for (const asset of assets)
      answers.set(
        asset.assetId,
        asset.readable && asset.purpose !== 'board' ? asset : null
      );
  }
  return answers;
}

/** A material this tab lost access to: every asset is checked before it
 * shows again (its copies stay for the check to decide). */
export function forgetAssetChecks() {
  for (const entry of known.values()) entry.confirmed = 0;
}

/** At sign-out: nothing of the last account's stays in this tab (the device
 * store is claimed apart, accountData.ts). */
export function forgetAssets() {
  era += 1;
  clearInterval(rechecking);
  rechecking = undefined;
  for (const entry of known.values()) revokeUrls(entry);
  known.clear();
  loading.clear();
}
