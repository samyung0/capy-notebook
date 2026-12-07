import type { ResolvedEditorAsset } from '@/api/editorAssets';

/** Signed links a tab already holds, by asset, in memory only (Epo 2026-11-06,
 * Q678 A, narrowing the 2026-09-11 "each consumer fetches its own"): a note and
 * its Preview, a quiz's or a set's views, show an image once, offline too. One may
 * keep working up to its lifetime after access goes; a refused read clears them. */
const links = new Map<string, ResolvedEditorAsset>();

/** How long before its expiry a link stops being handed out. */
const EXPIRY_MARGIN_MS = 30_000;

const live = (link: ResolvedEditorAsset) =>
  Date.parse(link.expiresAt) - Date.now() > EXPIRY_MARGIN_MS;

/** A link still good now, to paint without waiting. */
export function heldAssetLink(assetId: string) {
  const link = links.get(assetId);
  return link && live(link) ? link : undefined;
}

interface Asking {
  controller: AbortController;
  promise: Promise<ResolvedEditorAsset>;
  /** Callers still waiting; the request stops once none is. */
  waiting: number;
}

/** Resolves in flight, by asset: views of one image that ask together (a
 * note, its Preview and an embed of the same quiz) share one request. */
const asking = new Map<string, Asking>();

function ask(assetId: string, signal: AbortSignal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  let request = asking.get(assetId);
  if (!request) {
    const controller = new AbortController();
    const started: Asking = {
      controller,
      // Its module holds the upload code, which shared pages never load.
      promise: import('@/api/editorAssets').then(({ resolveEditorAsset }) =>
        resolveEditorAsset(assetId, controller.signal)
      ),
      waiting: 0,
    };
    started.promise
      .catch(() => undefined)
      .finally(() => {
        if (asking.get(assetId) === started) asking.delete(assetId);
      });
    asking.set(assetId, started);
    request = started;
  }
  const shared = request;
  shared.waiting += 1;
  return new Promise<ResolvedEditorAsset>((resolve, reject) => {
    const leave = () => {
      shared.waiting -= 1;
      if (shared.waiting === 0) {
        shared.controller.abort();
        if (asking.get(assetId) === shared) asking.delete(assetId);
      }
      reject(signal.reason);
    };
    signal.addEventListener('abort', leave, { once: true });
    shared.promise.then(
      (link) => {
        signal.removeEventListener('abort', leave);
        resolve(link);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', leave);
        reject(error);
      }
    );
  });
}

/** The asset's link, asking only when none is good. `again`: the one held failed. */
export async function assetLink(
  assetId: string,
  signal: AbortSignal,
  again: boolean
) {
  const held = again ? undefined : links.get(assetId);
  if (held && live(held)) return held;
  try {
    const link = await ask(assetId, signal);
    links.set(assetId, link);
    return link;
  } catch (error) {
    if (signal.aborted) throw error;
    // Nothing decided (unreachable, a 5xx, a 429): the browser may still have the
    // image at its old link. Only an answer about the asset ends it.
    const status = (error as { status?: unknown }).status;
    const refused =
      typeof status === 'number' &&
      status >= 400 &&
      status < 500 &&
      status !== 429;
    if (held && !refused) return held;
    links.delete(assetId);
    throw error;
  }
}

/** At sign-out: another account in this tab asks for its own. */
export function forgetAssetLinks() {
  links.clear();
  asking.clear();
}
